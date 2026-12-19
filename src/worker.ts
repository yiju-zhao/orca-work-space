import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Disposable, OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  DEFAULT_GROUP_MODE,
  DEFAULT_MAX_SESSIONS_TO_SCAN,
  classifyWorkspaceRole,
  normalizeGroupMode,
  normalizeMaxSessions,
  parseRemoteHostSshMap,
  removeRemoteSshMapping,
  resolveRemoteSshAlias,
  upsertRemoteSshMapping,
  validateSshAlias,
  validateSshHostKey
} from './group-matcher'
import { computeSha256, createLocalWorkspaceNote, isExistingDirectory } from './local-fs'
import { createMultiFileWatcher, type LocalWatcherHandle } from './local-watcher'
import {
  buildSuggestedSshMappings,
  createPairedWorkspaceResolver,
  findFocusedWorkspace,
  isValidEnvironmentSelector,
  resolveOrcaCliCommand,
  type CliExecFileFn,
  type PairedWorkspaceResolver,
  type ResolvedWorkspaceEntry
} from './paired-resolver'
import {
  createPluginError,
  formatDisplayPath,
  isDangerousExternalOpenPath,
  isPathContained,
  isSensitiveCredentialPath,
  normalizeHttpUrl,
  sanitizePreviewBasename
} from './path-safety'
import type {
  AutoDetectSshAliasInput,
  CreateNoteInput,
  FileGroupMode,
  ListMentionsResult,
  OpenExternallyInput,
  OpenExternallyResult,
  OpenInEditorInput,
  OpenInEditorResult,
  OpenUrlInput,
  OpenUrlResult,
  QuickSettingsSnapshot,
  RemoveSshMappingInput,
  SaveSshMappingInput,
  UpdateQuickSettingsInput,
  WorkspaceStatus
} from './protocol'
import {
  createRemoteWorkspaceNote,
  discoverRemoteMentions,
  probeRemoteWorkspacePath,
  readRemotePreviewBytes,
  testRemoteSshAlias,
  type SshExecFileFn
} from './remote-ssh'
import {
  discoverLocalMentions,
  searchPairedEnvironmentHits,
  type PreDiscoveredSearchHit
} from './session-discovery'
import { discoverSshAliases, rankSshAliases } from './ssh-config'

type FocusedContext = PluginEvents['workspace.changed']['context']

type PluginSettings = {
  remoteHostSshMap: string
  defaultGroupMode: FileGroupMode
  maxSessionsToScan: number
  showMissingFiles: boolean
}

export type ExternalOpenExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => unknown

export type ClipboardExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => { stdin?: NodeJS.WritableStream | null } | unknown

export type OpenFileInOrcaCliInput = {
  workspaceId: string
  relPath: string
  environment?: string
  lineStart?: number
}

export type OpenFileInOrcaCliFn = (
  input: OpenFileInOrcaCliInput
) => Promise<{ opened: boolean; error?: string }>

export type WorkerDeps = {
  sshExecFile?: SshExecFileFn
  cliExecFile?: CliExecFileFn
  externalOpenExecFile?: ExternalOpenExecFileFn
  clipboardExecFile?: ClipboardExecFileFn
  openFileInOrcaCli?: OpenFileInOrcaCliFn
  platform?: NodeJS.Platform
  pairedResolver?: PairedWorkspaceResolver
  createMultiWatcher?: typeof createMultiFileWatcher
  discoverAliases?: () => Promise<string[]>
  homeDir?: string
  tempDir?: string
}

type LocalWorkspaceRoot = {
  id: string
  name: string
  realRoot: string
}

type RemoteWorkspaceRoot = {
  id: string
  name: string
  rootPath: string
}

function resolveRealDirSync(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath)
  } catch {
    return path.resolve(dirPath)
  }
}

function stripRuntimePrefix(workspaceId: string): string {
  const m = workspaceId.match(/^runtime:[^:]+::(.+)$/)
  return m ? m[1] : workspaceId
}

function normalizePosixDir(p: string): string {
  const norm = path.posix.normalize(p)
  if (norm.length > 1 && norm.endsWith('/')) {
    return norm.slice(0, -1)
  }
  return norm
}

function resolvePairedEnvSelector(active: {
  environmentName?: string | null
  hostId: string | null
}): string {
  const raw =
    active.environmentName?.trim() ||
    (active.hostId?.startsWith('runtime:')
      ? active.hostId.slice('runtime:'.length).trim()
      : active.hostId?.trim() || '')
  return raw && isValidEnvironmentSelector(raw) ? raw : ''
}

function buildLocalWorkspaceRoots(
  active: { workspaceId: string; workspaceName: string; path: string },
  listedWorkspaces: ReadonlyArray<{ id: string; name?: string | null; path?: string | null; hostId?: string | null }>
): { activeRoot: LocalWorkspaceRoot; otherRoots: LocalWorkspaceRoot[] } {
  const activeRoot: LocalWorkspaceRoot = {
    id: active.workspaceId,
    name: active.workspaceName,
    realRoot: resolveRealDirSync(active.path)
  }
  const otherRoots: LocalWorkspaceRoot[] = []
  for (const ws of listedWorkspaces) {
    if (!ws || !ws.id || !ws.path || ws.id === active.workspaceId) {
      continue
    }
    if (ws.hostId && ws.hostId !== 'local') {
      continue
    }
    otherRoots.push({
      id: ws.id,
      name: ws.name || path.basename(ws.path) || ws.id,
      realRoot: resolveRealDirSync(ws.path)
    })
  }
  // Sort deepest/longest paths first so nested workspaces win deterministically.
  otherRoots.sort((a, b) => b.realRoot.length - a.realRoot.length)
  return { activeRoot, otherRoots }
}

function findContainingLocalWorkspace(
  realFilePath: string,
  roots: { activeRoot: LocalWorkspaceRoot; otherRoots: LocalWorkspaceRoot[] },
  homeDir: string
): { workspaceId: string; workspaceName: string; relPath: string } | null {
  const tryRoot = (root: LocalWorkspaceRoot) => {
    if (!isPathContained(root.realRoot, realFilePath, path.sep)) {
      return null
    }
    const display = formatDisplayPath(realFilePath, root.realRoot, homeDir)
    if (!display.inWorkspace || !display.relPathInWorkspace) {
      return null
    }
    return {
      workspaceId: root.id,
      workspaceName: root.name,
      relPath: display.relPathInWorkspace
    }
  }

  // Pick deepest matching root across active and sibling workspaces (tie-break favors activeRoot).
  const candidates = [roots.activeRoot, ...roots.otherRoots].sort((a, b) => {
    const diff = b.realRoot.length - a.realRoot.length
    if (diff !== 0) {
      return diff
    }
    if (a.id === roots.activeRoot.id) return -1
    if (b.id === roots.activeRoot.id) return 1
    return 0
  })

  for (const root of candidates) {
    const hit = tryRoot(root)
    if (hit) {
      return hit
    }
  }
  return null
}

function buildRemoteWorkspaceRoots(
  active: { workspaceId: string; workspaceName: string; path: string },
  envWorkspaces: readonly ResolvedWorkspaceEntry[]
): { activeRoot: RemoteWorkspaceRoot; otherRoots: RemoteWorkspaceRoot[] } {
  const activeCleanId = stripRuntimePrefix(active.workspaceId)
  const activeRoot: RemoteWorkspaceRoot = {
    id: activeCleanId,
    name: active.workspaceName,
    rootPath: normalizePosixDir(active.path)
  }
  const seenIds = new Set<string>([activeCleanId])
  const otherRoots: RemoteWorkspaceRoot[] = []
  for (const ws of envWorkspaces) {
    if (!ws || !ws.id || !ws.path) {
      continue
    }
    const cleanId = stripRuntimePrefix(ws.id)
    if (seenIds.has(cleanId)) {
      continue
    }
    seenIds.add(cleanId)
    otherRoots.push({
      id: cleanId,
      name: ws.name || path.posix.basename(ws.path) || cleanId,
      rootPath: normalizePosixDir(ws.path)
    })
  }
  otherRoots.sort((a, b) => b.rootPath.length - a.rootPath.length)
  return { activeRoot, otherRoots }
}

function findContainingRemoteWorkspace(
  filePath: string,
  roots: { activeRoot: RemoteWorkspaceRoot; otherRoots: RemoteWorkspaceRoot[] }
): { workspaceId: string; workspaceName: string; relPath: string } | null {
  const normFile = path.posix.normalize(filePath)
  const tryRoot = (root: RemoteWorkspaceRoot) => {
    if (!isPathContained(root.rootPath, normFile, '/')) {
      return null
    }
    const rel = path.posix.relative(root.rootPath, normFile)
    if (!rel || rel === '.' || rel.startsWith('../') || rel === '..' || path.posix.isAbsolute(rel)) {
      return null
    }
    return {
      workspaceId: root.id,
      workspaceName: root.name,
      relPath: rel
    }
  }

  const candidates = [roots.activeRoot, ...roots.otherRoots].sort((a, b) => {
    const diff = b.rootPath.length - a.rootPath.length
    if (diff !== 0) {
      return diff
    }
    if (a.id === roots.activeRoot.id) return -1
    if (b.id === roots.activeRoot.id) return 1
    return 0
  })

  for (const root of candidates) {
    const hit = tryRoot(root)
    if (hit) {
      return hit
    }
  }
  return null
}

function openFileInOrcaCli(
  input: OpenFileInOrcaCliInput,
  execFileImpl: CliExecFileFn = execFile as unknown as CliExecFileFn,
  orcaCommand: string = resolveOrcaCliCommand()
): Promise<{ opened: boolean; error?: string }> {
  const wsId = input.workspaceId.trim()
  const relPath = input.relPath.trim()
  if (!wsId || wsId.startsWith('-') || wsId.includes('\0')) {
    return Promise.resolve({ opened: false, error: 'Invalid workspaceId.' })
  }
  if (!relPath || relPath.includes('\0')) {
    return Promise.resolve({ opened: false, error: 'Invalid relative file path.' })
  }

  const args: string[] = ['file', 'open']
  if (input.environment) {
    if (!isValidEnvironmentSelector(input.environment)) {
      return Promise.resolve({ opened: false, error: 'Invalid environment selector.' })
    }
    args.push('--environment', input.environment)
  }
  args.push('--path', relPath, '--worktree', wsId)
  if (
    typeof input.lineStart === 'number' &&
    Number.isInteger(input.lineStart) &&
    input.lineStart > 0
  ) {
    args.push('--line', String(input.lineStart))
  }
  args.push('--focus', '--json')

  return new Promise((resolve) => {
    execFileImpl(
      orcaCommand,
      args,
      { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (stdout) {
          try {
            const parsed = JSON.parse(stdout) as {
              ok?: boolean
              result?: { opened?: boolean }
              error?: { message?: string; code?: string }
            }
            if (parsed && parsed.ok && parsed.result?.opened) {
              resolve({ opened: true })
              return
            }
            if (parsed && parsed.error?.message) {
              resolve({ opened: false, error: parsed.error.message })
              return
            }
          } catch {
            // Fall through to generic error handling below.
          }
        }
        if (error) {
          resolve({
            opened: false,
            error: stderr?.trim() || error.message || 'orca file open failed'
          })
          return
        }
        resolve({ opened: false, error: 'orca file open did not confirm opened' })
      }
    )
  })
}

const MAX_CLIPBOARD_TEXT_LEN = 8192

async function writeClipboardText(
  text: unknown,
  execFileImpl: ClipboardExecFileFn = execFile as unknown as ClipboardExecFileFn,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  if (typeof text !== 'string' || text.length === 0) {
    throw createPluginError('invalid_params', 'Clipboard text must be a non-empty string.')
  }
  if (text.length > MAX_CLIPBOARD_TEXT_LEN) {
    throw createPluginError(
      'invalid_params',
      `Clipboard text exceeds maximum length (${MAX_CLIPBOARD_TEXT_LEN}).`
    )
  }
  if (text.includes('\0')) {
    throw createPluginError('invalid_params', 'Clipboard text cannot contain NUL bytes.')
  }

  const pipeToCommand = (cmd: string, args: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      let settled = false
      const finish = (err?: Error) => {
        if (settled) {
          return
        }
        settled = true
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }
      try {
        const child = execFileImpl(cmd, args, { timeout: 3000 }, (error, _stdout, stderr) => {
          if (error) {
            finish(new Error(stderr?.trim() || error.message || `${cmd} failed`))
            return
          }
          finish()
        }) as { stdin?: NodeJS.WritableStream | null } | undefined
        if (!child || !child.stdin) {
          finish(new Error(`${cmd} did not expose stdin`))
          return
        }
        child.stdin.on('error', () => {
          // Ignore broken pipe; execFile callback reports the exit error.
        })
        child.stdin.end(text, 'utf8')
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })

  if (platform === 'darwin') {
    try {
      await pipeToCommand('pbcopy', [])
      return
    } catch (err) {
      throw createPluginError(
        'action_failed',
        `Failed to write clipboard via pbcopy: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  if (platform === 'linux') {
    const candidates: Array<[string, readonly string[]]> = [
      ['wl-copy', []],
      ['xclip', ['-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--input']]
    ]
    let lastError: unknown = null
    for (const [cmd, args] of candidates) {
      try {
        await pipeToCommand(cmd, args)
        return
      } catch (err) {
        lastError = err
      }
    }
    throw createPluginError(
      'action_failed',
      `Failed to write clipboard on Linux: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    )
  }

  throw createPluginError('action_failed', `Clipboard copy is not supported on platform ${platform}.`)
}

let activeTeardown: (() => void) | null = null

/**
 * Recursively converts any value into a strict JSON-compatible value accepted by Orca IPC:
 * - Omits object keys whose values are `undefined`, `function`, or `symbol`
 * - Replaces `NaN` / `Infinity` / `-Infinity` numbers with `null`
 * - Replaces `undefined` array elements with `null`
 */
export function toStrictJsonValue<T>(value: T): T {
  const sanitize = (v: unknown): unknown => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') {
      return v
    }
    if (typeof v === 'number') {
      return Number.isFinite(v) ? v : null
    }
    if (typeof v === 'bigint') {
      return v.toString()
    }
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
      return undefined
    }
    if (Array.isArray(v)) {
      return v.map((item) => {
        const clean = sanitize(item)
        return clean === undefined ? null : clean
      })
    }
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, rawVal] of Object.entries(v as Record<string, unknown>)) {
        const clean = sanitize(rawVal)
        if (clean !== undefined) {
          out[k] = clean
        }
      }
      return out
    }
    return null
  }
  return sanitize(value) as T
}

function statusSignature(state: WorkspaceStatus): string {
  return JSON.stringify(state)
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    return {
      remoteHostSshMap: typeof raw.remoteHostSshMap === 'string' ? raw.remoteHostSshMap : '',
      defaultGroupMode: normalizeGroupMode(raw.defaultGroupMode),
      maxSessionsToScan: normalizeMaxSessions(raw.maxSessionsToScan),
      showMissingFiles: raw.showMissingFiles === true
    }
  } catch {
    return {
      remoteHostSshMap: '',
      defaultGroupMode: DEFAULT_GROUP_MODE,
      maxSessionsToScan: DEFAULT_MAX_SESSIONS_TO_SCAN,
      showMissingFiles: false
    }
  }
}

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps = {}): () => void {
  const disposables: Disposable[] = []
  const multiWatchFactory = deps.createMultiWatcher ?? createMultiFileWatcher
  const sshExec = deps.sshExecFile
  const cliExec = deps.cliExecFile
  const openFileInOrcaCliFn: OpenFileInOrcaCliFn =
    deps.openFileInOrcaCli ?? ((input) => openFileInOrcaCli(input, cliExec))
  const externalOpenExec: ExternalOpenExecFileFn =
    deps.externalOpenExecFile ?? (execFile as unknown as ExternalOpenExecFileFn)
  const clipboardExec: ClipboardExecFileFn =
    deps.clipboardExecFile ?? (execFile as unknown as ClipboardExecFileFn)
  const runtimePlatform = deps.platform ?? process.platform
  const homeDir = deps.homeDir ?? os.homedir()
  const tempBaseDir = deps.tempDir ?? os.tmpdir()
  const pairedResolver =
    deps.pairedResolver ?? createPairedWorkspaceResolver({ execFileImpl: cliExec })
  const discoverAliasesFn = deps.discoverAliases ?? (() => discoverSshAliases({ homeDir }))

  let disposed = false
  let refreshEpoch = 0
  let initialized = false
  let lastContext: FocusedContext | undefined = undefined
  let currentSettings: PluginSettings = {
    remoteHostSshMap: '',
    defaultGroupMode: DEFAULT_GROUP_MODE,
    maxSessionsToScan: DEFAULT_MAX_SESSIONS_TO_SCAN,
    showMissingFiles: false
  }
  let currentState: WorkspaceStatus = {
    status: 'inactive',
    reason: 'no-workspace',
    workspaceName: null,
    workspaceKind: null,
    path: null,
    hostId: null,
    defaultGroupMode: DEFAULT_GROUP_MODE
  }

  // Per-active-workspace allowlist of mentioned/created file paths + pinned notes created in session.
  let activeWorkspaceIdForCache: string | null = null
  const allowedReadPaths = new Set<string>()
  const pinnedNotePaths = new Set<string>()
  let watchedTranscriptPaths: string[] = []
  let fileWatcher: LocalWatcherHandle | null = null
  let watcherKey = ''

  const stopWatchers = (): void => {
    if (fileWatcher) {
      fileWatcher.dispose()
      fileWatcher = null
    }
    watcherKey = ''
  }

  const resetWorkspaceFileState = (nextWorkspaceId: string | null): void => {
    if (activeWorkspaceIdForCache !== nextWorkspaceId) {
      activeWorkspaceIdForCache = nextWorkspaceId
      allowedReadPaths.clear()
      pinnedNotePaths.clear()
      watchedTranscriptPaths = []
      stopWatchers()
    }
  }

  const syncLocalWatchers = (state: WorkspaceStatus): void => {
    if (disposed || state.status !== 'active' || state.transport.kind !== 'local') {
      stopWatchers()
      return
    }
    const targets = [...watchedTranscriptPaths]
    const nextKey = `${state.workspaceId}::${targets.join('|')}`
    if (nextKey === watcherKey && fileWatcher) {
      return
    }
    stopWatchers()
    if (targets.length === 0) {
      return
    }
    watcherKey = nextKey
    const targetWorkspaceId = state.workspaceId
    fileWatcher = multiWatchFactory(
      targets,
      () => {
        if (disposed) {
          return
        }
        if (currentState.status === 'active' && currentState.workspaceId === targetWorkspaceId) {
          orca.panels.post('workspace.filesChanged', {
            workspaceId: targetWorkspaceId,
            reason: 'fs-watch'
          })
        }
      },
      {
        debounceMs: 500,
        onError: (err) => {
          orca.log(`fs.watch error: ${String(err)}`)
        }
      }
    )
  }

  const evaluateState = async (
    contextOverride?: FocusedContext | null,
    options: { emitState?: boolean; forceRefreshPaired?: boolean } = {}
  ): Promise<WorkspaceStatus> => {
    const epoch = ++refreshEpoch
    const settings = await readSettings(orca)
    currentSettings = settings

    let context: FocusedContext
    if (contextOverride !== undefined) {
      context = contextOverride
      lastContext = contextOverride
    } else {
      context = await orca.host.call('workspace.readContext')
      lastContext = context
    }

    let nextState: WorkspaceStatus

    if (!context || !context.workspaceId) {
      nextState = {
        status: 'inactive',
        reason: 'no-workspace',
        workspaceName: context?.displayName ?? null,
        workspaceKind: null,
        path: null,
        hostId: null,
        defaultGroupMode: settings.defaultGroupMode
      }
    } else {
      const listResult = await orca.host.call('workspace.list')
      let workspace: ResolvedWorkspaceEntry | null = findFocusedWorkspace(
        context.workspaceId,
        listResult.workspaces
      )

      if (!workspace) {
        workspace = await pairedResolver.resolve(context.workspaceId, {
          forceRefresh: options.forceRefreshPaired
        })
      }

      if (!workspace || !workspace.path) {
        nextState = {
          status: 'inactive',
          reason: 'not-found',
          workspaceName: context.displayName || null,
          workspaceKind: null,
          path: null,
          hostId: null,
          defaultGroupMode: settings.defaultGroupMode
        }
      } else {
        const workspaceRole = classifyWorkspaceRole(workspace.kind, workspace.path)
        const isLocalHost = !workspace.hostId || workspace.hostId === 'local'
        const existsLocally = isLocalHost ? await isExistingDirectory(workspace.path) : false

        if (isLocalHost && existsLocally) {
          nextState = {
            status: 'active',
            workspaceId: context.workspaceId,
            workspaceName: workspace.name || context.displayName || 'Work Space',
            workspaceRole,
            path: workspace.path,
            hostId: workspace.hostId,
            environmentName: workspace.environmentName ?? null,
            transport: { kind: 'local' },
            defaultGroupMode: settings.defaultGroupMode
          }
        } else {
          const sshMapping = resolveRemoteSshAlias(settings.remoteHostSshMap, {
            hostId: workspace.hostId,
            runtimeHostId: workspace.runtimeHostId,
            environmentName: workspace.environmentName,
            workspaceName: workspace.name,
            project: workspace.project
          })

          if (sshMapping.kind === 'mapped') {
            nextState = {
              status: 'active',
              workspaceId: context.workspaceId,
              workspaceName: workspace.name || context.displayName || 'Work Space',
              workspaceRole,
              path: workspace.path,
              hostId: workspace.hostId,
              environmentName: workspace.environmentName ?? null,
              transport: { kind: 'ssh', alias: sshMapping.alias },
              defaultGroupMode: settings.defaultGroupMode
            }
          } else if (sshMapping.kind === 'invalid') {
            nextState = {
              status: 'inactive',
              reason: 'invalid-ssh-alias',
              workspaceName: workspace.name,
              workspaceKind: workspace.kind,
              path: workspace.path,
              hostId: workspace.hostId,
              detail: sshMapping.reason,
              defaultGroupMode: settings.defaultGroupMode
            }
          } else if (workspace.hostId && workspace.hostId !== 'local') {
            const suggestions = buildSuggestedSshMappings(
              workspace.hostId,
              workspace.environmentName
            )
            const rawAliases = await discoverAliasesFn()
            const { aliases: detectedSshAliases, recommended: recommendedSshAlias } = rankSshAliases(
              rawAliases,
              workspace.environmentName
            )
            const cleanEnvName = workspace.environmentName?.trim() || ''
            const recommendedHostKey =
              cleanEnvName && validateSshHostKey(cleanEnvName) ? cleanEnvName : workspace.hostId
            nextState = {
              status: 'unmapped-remote',
              workspaceId: context.workspaceId,
              workspaceName: workspace.name || context.displayName || 'Work Space',
              workspaceRole,
              path: workspace.path,
              hostId: workspace.hostId,
              environmentName: workspace.environmentName ?? null,
              suggestedMapping: suggestions.suggestedMapping,
              ...(suggestions.alternateMapping ? { alternateMapping: suggestions.alternateMapping } : {}),
              detectedSshAliases,
              recommendedSshAlias,
              recommendedHostKey,
              defaultGroupMode: settings.defaultGroupMode
            }
          } else {
            nextState = {
              status: 'inactive',
              reason: 'not-found',
              workspaceName: workspace.name,
              workspaceKind: workspace.kind,
              path: workspace.path,
              hostId: workspace.hostId,
              detail: `Local directory does not exist: ${workspace.path}`,
              defaultGroupMode: settings.defaultGroupMode
            }
          }
        }
      }
    }

    if (disposed || epoch !== refreshEpoch) {
      return currentState
    }

    const changed = !initialized || statusSignature(currentState) !== statusSignature(nextState)
    currentState = nextState
    initialized = true
    resetWorkspaceFileState(currentState.status === 'active' ? currentState.workspaceId : null)
    syncLocalWatchers(currentState)

    if (options.emitState !== false && changed) {
      orca.panels.post('workspace.stateChanged', toStrictJsonValue(currentState))
    }

    return toStrictJsonValue(currentState)
  }

  const requireActiveWorkspace = async (
    workspaceId: unknown
  ): Promise<Extract<WorkspaceStatus, { status: 'active' }>> => {
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw createPluginError('invalid_params', 'workspaceId is required.')
    }
    if (!initialized) {
      await evaluateState(undefined, { emitState: false })
    }
    if (currentState.status !== 'active' || currentState.workspaceId !== workspaceId) {
      await evaluateState(undefined, { emitState: true })
    }
    if (currentState.status !== 'active') {
      throw createPluginError('not_permitted', 'No active workspace is currently focused.')
    }
    if (currentState.workspaceId !== workspaceId) {
      throw createPluginError(
        'not_permitted',
        'Requested workspaceId does not match the active focused workspace.'
      )
    }
    return currentState
  }

  const requireAllowedMentionedPath = (filePath: unknown): string => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw createPluginError('invalid_params', 'filePath is required.')
    }
    const clean = filePath.trim()
    if (isSensitiveCredentialPath(clean, homeDir)) {
      throw createPluginError('not_permitted', 'Access to sensitive credential files is blocked.')
    }
    if (!allowedReadPaths.has(clean)) {
      throw createPluginError(
        'not_permitted',
        'Requested file is not among the active workspace conversation-mentioned files.'
      )
    }
    return clean
  }

  const applyMissingFilesVisibility = (
    res: ListMentionsResult,
    showMissingFiles: boolean
  ): ListMentionsResult => {
    if (showMissingFiles) {
      return {
        ...res,
        hiddenMissingCount: 0
      }
    }
    const visibleFiles = res.files.filter((f) => f.exists)
    const hiddenMissingCount = res.files.length - visibleFiles.length
    return {
      ...res,
      files: visibleFiles,
      hiddenMissingCount
    }
  }

  const handleListMentions = async (input: {
    workspaceId: string
    refresh?: boolean
  }): Promise<ListMentionsResult> => {
    const active = await requireActiveWorkspace(input?.workspaceId)
    const settings = await readSettings(orca)
    currentSettings = settings

    if (active.transport.kind === 'local') {
      const [discovered, listResult] = await Promise.all([
        discoverLocalMentions({
          workspaceId: active.workspaceId,
          workspaceName: active.workspaceName,
          workspacePath: active.path,
          workspaceRole: active.workspaceRole,
          editableRootDirs: [],
          maxSessions: settings.maxSessionsToScan,
          pinnedNotePaths,
          execFileImpl: cliExec,
          homeDir
        }),
        orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
      ])

      const localRoots = buildLocalWorkspaceRoots(active, listResult.workspaces)
      for (const f of discovered.result.files) {
        f.canOpenInOrcaEditor =
          f.entryKind !== 'url' &&
          f.exists &&
          !f.protected &&
          Boolean(findContainingLocalWorkspace(f.path, localRoots, homeDir))
      }

      allowedReadPaths.clear()
      for (const p of discovered.allowedReadPaths) {
        allowedReadPaths.add(p)
      }
      watchedTranscriptPaths = discovered.transcriptPaths
      syncLocalWatchers(active)
      return applyMissingFilesVisibility(discovered.result, settings.showMissingFiles)
    }

    const envSelector = resolvePairedEnvSelector(active)
    const [preDiscoveredHits, envWorkspaces] = envSelector
      ? await Promise.all([
          searchPairedEnvironmentHits({
            environmentSelector: envSelector,
            workspaceName: active.workspaceName,
            workspacePath: active.path,
            workspaceRole: active.workspaceRole,
            maxSessions: settings.maxSessionsToScan,
            execFileImpl: cliExec
          }),
          pairedResolver.listEnvironmentWorkspaces(envSelector).catch(() => [])
        ])
      : [[] as PreDiscoveredSearchHit[], [] as ResolvedWorkspaceEntry[]]

    const remoteRes = await discoverRemoteMentions(
      active.transport.alias,
      {
        workspaceId: active.workspaceId,
        workspacePath: active.path,
        workspaceName: active.workspaceName,
        workspaceRole: active.workspaceRole,
        maxSessions: settings.maxSessionsToScan,
        pinnedNotePaths: Array.from(pinnedNotePaths),
        preDiscoveredHits
      },
      sshExec
    )
    const remoteRoots = envSelector ? buildRemoteWorkspaceRoots(active, envWorkspaces) : null
    allowedReadPaths.clear()
    for (const f of remoteRes.files) {
      if (f.entryKind !== 'url' && f.exists && !f.protected) {
        allowedReadPaths.add(f.path)
      }
      f.canOpenInOrcaEditor =
        f.entryKind !== 'url' &&
        f.exists &&
        !f.protected &&
        Boolean(remoteRoots && findContainingRemoteWorkspace(f.path, remoteRoots))
    }
    return applyMissingFilesVisibility(remoteRes, settings.showMissingFiles)
  }

  const handleCreateNote = async (input: CreateNoteInput) => {
    const active = await requireActiveWorkspace(input?.workspaceId)
    const result =
      active.transport.kind === 'local'
        ? await createLocalWorkspaceNote(active.path, input, homeDir)
        : await createRemoteWorkspaceNote(active.transport.alias, active.path, input, sshExec)

    if (result.ok) {
      allowedReadPaths.add(result.filePath)
      pinnedNotePaths.add(result.filePath)
      orca.panels.post('workspace.filesChanged', {
        workspaceId: active.workspaceId,
        reason: 'create'
      })
    }
    return result
  }

  disposables.push(
    orca.events.on('workspace.changed', async (payload) => {
      try {
        await evaluateState(payload.context, { emitState: true })
      } catch (err) {
        orca.log(`workspace.changed handler error: ${String(err)}`)
      }
    })
  )

  disposables.push(
    orca.settings.onDidChange(async () => {
      try {
        const prevScanSig = JSON.stringify([
          currentSettings.remoteHostSshMap,
          currentSettings.maxSessionsToScan,
          currentSettings.showMissingFiles
        ])
        const next = await evaluateState(lastContext, { emitState: true })
        const nextScanSig = JSON.stringify([
          currentSettings.remoteHostSshMap,
          currentSettings.maxSessionsToScan,
          currentSettings.showMissingFiles
        ])
        if (next.status === 'active' && prevScanSig !== nextScanSig) {
          orca.panels.post('workspace.filesChanged', {
            workspaceId: next.workspaceId,
            reason: 'settings'
          })
        }
      } catch (err) {
        orca.log(`settings.onDidChange handler error: ${String(err)}`)
      }
    })
  )

  disposables.push(
    orca.panels.handle('workspace.getState', async (input) => {
      if (!initialized || input?.refresh) {
        return toStrictJsonValue(
          await evaluateState(undefined, {
            emitState: false,
            forceRefreshPaired: Boolean(input?.refresh)
          })
        )
      }
      return toStrictJsonValue(currentState)
    })
  )

  disposables.push(
    orca.panels.handle('workspace.listMentions', async (input) =>
      toStrictJsonValue(await handleListMentions(input))
    )
  )
  disposables.push(
    orca.panels.handle('workspace.listFiles', async (input) =>
      toStrictJsonValue(await handleListMentions(input))
    )
  )

  disposables.push(
    orca.panels.handle('workspace.createNote', async (input) =>
      toStrictJsonValue(await handleCreateNote(input))
    )
  )
  disposables.push(
    orca.panels.handle('workspace.createFile', async (input) =>
      toStrictJsonValue(await handleCreateNote(input))
    )
  )

  const runExternalCommand = (cmd: string, args: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      externalOpenExec(cmd, args, { timeout: 10_000 }, (error, _stdout, stderr) => {
        if (error) {
          reject(
            createPluginError(
              'action_failed',
              `Failed to open externally: ${stderr?.trim() || error.message}`
            )
          )
          return
        }
        resolve()
      })
    })

  const openAllowedPathExternally = async (
    active: Extract<WorkspaceStatus, { status: 'active' }>,
    allowedPath: string,
    options: { revealOnly?: boolean } = {}
  ): Promise<OpenExternallyResult> => {
    if (active.transport.kind === 'ssh') {
      if (isDangerousExternalOpenPath(allowedPath)) {
        return {
          opened: false,
          reason: '安全保护：远端脚本文件不支持直接外部打开。'
        }
      }

      const fetched = await readRemotePreviewBytes(active.transport.alias, allowedPath, sshExec)
      if (isSensitiveCredentialPath(fetched.filePath, homeDir)) {
        throw createPluginError('not_permitted', 'Access to sensitive credential files is blocked.')
      }
      if (isDangerousExternalOpenPath(fetched.filePath)) {
        return {
          opened: false,
          reason: '安全保护：远端脚本文件不支持直接外部打开。'
        }
      }

      const previewDir = path.join(tempBaseDir, 'orca-workspace-preview')
      fs.mkdirSync(previewDir, { recursive: true, mode: 0o700 })
      const realPreviewDir = fs.realpathSync(previewDir)
      const sha12 = computeSha256(`${active.transport.alias}:${fetched.filePath}`).slice(0, 12)
      const safeName = sanitizePreviewBasename(fetched.name)
      const tempPath = path.join(realPreviewDir, `${sha12}-${safeName}`)

      if (!isPathContained(realPreviewDir, tempPath, path.sep)) {
        throw createPluginError('not_permitted', 'Temp preview path escapes preview directory.')
      }

      try {
        // Always unlink existing entry without following symlinks before creating read-only copy.
        fs.lstatSync(tempPath)
        fs.unlinkSync(tempPath)
      } catch (err) {
        if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
          throw err
        }
      }

      fs.writeFileSync(tempPath, fetched.bytes, { mode: 0o444, flag: 'wx' })
      fs.chmodSync(tempPath, 0o444)

      const realTempPath = fs.realpathSync(tempPath)
      if (!isPathContained(realPreviewDir, realTempPath, path.sep)) {
        throw createPluginError('not_permitted', 'Temp preview file escaped preview directory.')
      }

      if (runtimePlatform === 'darwin') {
        if (options.revealOnly) {
          await runExternalCommand('open', ['-R', '--', realTempPath])
          return { opened: true, mode: 'remote-temp-revealed' }
        }
        await runExternalCommand('open', ['--', realTempPath])
        return { opened: true, mode: 'remote-temp-external' }
      }
      if (runtimePlatform === 'linux') {
        if (options.revealOnly) {
          await runExternalCommand('xdg-open', [path.dirname(realTempPath)])
          return { opened: true, mode: 'remote-temp-revealed' }
        }
        await runExternalCommand('xdg-open', [realTempPath])
        return { opened: true, mode: 'remote-temp-external' }
      }
      return {
        opened: false,
        reason: `当前平台 (${runtimePlatform}) 暂不支持外部打开。`
      }
    }

    let realPath: string
    try {
      fs.lstatSync(allowedPath)
      const st = fs.statSync(allowedPath)
      if (!st.isFile()) {
        throw createPluginError('not_permitted', 'External open only supports regular files.')
      }
      realPath = fs.realpathSync(allowedPath)
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err) {
        throw err
      }
      throw createPluginError('action_failed', `File does not exist: ${allowedPath}`)
    }

    if (isSensitiveCredentialPath(realPath, homeDir)) {
      throw createPluginError('not_permitted', 'Access to sensitive credential files is blocked.')
    }

    const isDangerous = isDangerousExternalOpenPath(realPath)
    const shouldReveal = Boolean(options.revealOnly) || isDangerous

    if (runtimePlatform === 'darwin') {
      if (shouldReveal) {
        await runExternalCommand('open', ['-R', '--', realPath])
        return {
          opened: true,
          mode: 'revealed-in-finder',
          reason: options.revealOnly ? 'requested-reveal' : 'executable-guard'
        }
      }
      await runExternalCommand('open', ['--', realPath])
      return {
        opened: true,
        mode: 'external-app'
      }
    }

    if (runtimePlatform === 'linux') {
      if (shouldReveal) {
        await runExternalCommand('xdg-open', [path.dirname(realPath)])
        return {
          opened: true,
          mode: 'revealed-in-finder',
          reason: options.revealOnly ? 'requested-reveal' : 'executable-guard'
        }
      }
      await runExternalCommand('xdg-open', [realPath])
      return {
        opened: true,
        mode: 'external-app'
      }
    }

    return {
      opened: false,
      reason: `当前平台 (${runtimePlatform}) 暂不支持外部打开。`
    }
  }

  const fallbackToExternalOrReason = async (
    active: Extract<WorkspaceStatus, { status: 'active' }>,
    allowedPath: string,
    fallbackToExternal: boolean,
    reason: string
  ): Promise<OpenInEditorResult> => {
    if (!fallbackToExternal) {
      return toStrictJsonValue({ opened: false as const, reason })
    }
    const extRes = await openAllowedPathExternally(active, allowedPath)
    if (!extRes.opened) {
      return toStrictJsonValue({ opened: false as const, reason: extRes.reason })
    }
    if (extRes.mode === 'revealed-in-finder') {
      return toStrictJsonValue({
        opened: true as const,
        mode: 'revealed-in-finder' as const,
        reason: extRes.reason,
        fallbackFromOrca: true as const
      })
    }
    if (extRes.mode === 'remote-temp-external') {
      return toStrictJsonValue({
        opened: true as const,
        mode: 'remote-temp-external' as const,
        fallbackFromOrca: true as const
      })
    }
    return toStrictJsonValue({
      opened: true as const,
      mode: 'external-app' as const,
      fallbackFromOrca: true as const
    })
  }

  disposables.push(
    orca.panels.handle(
      'workspace.openInEditor',
      async (input: OpenInEditorInput): Promise<OpenInEditorResult> => {
        const active = await requireActiveWorkspace(input?.workspaceId)
        const allowedPath = requireAllowedMentionedPath(input?.filePath)
        const fallbackToExternal = Boolean(input?.fallbackToExternal)
        const lineStart =
          typeof input?.lineStart === 'number' &&
          Number.isInteger(input.lineStart) &&
          input.lineStart > 0
            ? input.lineStart
            : undefined

        if (active.transport.kind === 'local') {
          let realPath: string
          try {
            const st = fs.statSync(allowedPath)
            if (!st.isFile()) {
              return toStrictJsonValue({
                opened: false as const,
                reason: '目标不是普通文件，无法打开。'
              })
            }
            realPath = fs.realpathSync(allowedPath)
          } catch {
            return toStrictJsonValue({
              opened: false as const,
              reason: '文件在当前主机不存在，无法打开。'
            })
          }

          if (isSensitiveCredentialPath(realPath, homeDir)) {
            throw createPluginError('not_permitted', 'Access to sensitive credential files is blocked.')
          }

          const listResult = await orca.host
            .call('workspace.list')
            .catch(() => ({ workspaces: [], truncated: false }))
          const localRoots = buildLocalWorkspaceRoots(active, listResult.workspaces)
          const matched = findContainingLocalWorkspace(realPath, localRoots, homeDir)

          if (!matched) {
            return fallbackToExternalOrReason(
              active,
              allowedPath,
              fallbackToExternal,
              '该文件不在已注册的本地 Orca 工作区内。'
            )
          }

          const cliRes = await openFileInOrcaCliFn({
            workspaceId: matched.workspaceId,
            relPath: matched.relPath,
            lineStart
          })
          if (cliRes.opened) {
            return toStrictJsonValue({
              opened: true as const,
              mode: 'orca-editor' as const,
              workspaceName: matched.workspaceName
            })
          }

          if (orca.host.has('editor.open')) {
            if (matched.workspaceId !== active.workspaceId && orca.host.has('workspace.open')) {
              await orca.host
                .call('workspace.open', { workspaceId: matched.workspaceId })
                .catch(() => undefined)
            }
            const res = await orca.host.call('editor.open', {
              workspaceId: matched.workspaceId,
              path: matched.relPath
            })
            if (res.opened) {
              return toStrictJsonValue({
                opened: true as const,
                mode: 'orca-editor' as const,
                workspaceName: matched.workspaceName
              })
            }
          }

          return fallbackToExternalOrReason(
            active,
            allowedPath,
            fallbackToExternal,
            'Orca 编辑器未能打开该文件。'
          )
        }

        // Paired remote workspace (`ssh`): open & focus via `orca file open --environment <env> --focus`
        const envSelector = resolvePairedEnvSelector(active)
        if (!envSelector) {
          return fallbackToExternalOrReason(
            active,
            allowedPath,
            fallbackToExternal,
            '当前远程主机未关联配对 Orca 环境。'
          )
        }

        const envWorkspaces = await pairedResolver
          .listEnvironmentWorkspaces(envSelector)
          .catch(() => [])
        const remoteRoots = buildRemoteWorkspaceRoots(active, envWorkspaces)
        const matched = findContainingRemoteWorkspace(allowedPath, remoteRoots)
        if (!matched) {
          return fallbackToExternalOrReason(
            active,
            allowedPath,
            fallbackToExternal,
            '该文件不在该远程主机已注册的 Orca 工作区内。'
          )
        }

        const cliRes = await openFileInOrcaCliFn({
          workspaceId: matched.workspaceId,
          relPath: matched.relPath,
          environment: envSelector,
          lineStart
        })
        if (cliRes.opened) {
          return toStrictJsonValue({
            opened: true as const,
            mode: 'orca-editor' as const,
            workspaceName: matched.workspaceName
          })
        }
        return fallbackToExternalOrReason(
          active,
          allowedPath,
          fallbackToExternal,
          cliRes.error ? `无法在 Orca 打开该远程文件（${cliRes.error}）。` : '无法在 Orca 打开该远程文件。'
        )
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'workspace.openExternally',
      async (input: OpenExternallyInput): Promise<OpenExternallyResult> => {
        const active = await requireActiveWorkspace(input?.workspaceId)
        const allowedPath = requireAllowedMentionedPath(input?.filePath)
        return toStrictJsonValue(
          await openAllowedPathExternally(active, allowedPath, {
            revealOnly: Boolean(input?.revealOnly)
          })
        )
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'workspace.openUrl',
      async (input: OpenUrlInput): Promise<OpenUrlResult> => {
        const safeUrl = normalizeHttpUrl(input?.url, { filterNoise: false })
        if (!safeUrl) {
          return toStrictJsonValue({
            ok: false as const,
            error: '仅支持打开合法的 http:// 或 https:// 链接（禁止凭证、控制字符或其他协议）。'
          })
        }
        try {
          if (runtimePlatform === 'darwin') {
            await runExternalCommand('open', [safeUrl])
            return toStrictJsonValue({ ok: true as const })
          }
          if (runtimePlatform === 'linux') {
            await runExternalCommand('xdg-open', [safeUrl])
            return toStrictJsonValue({ ok: true as const })
          }
          if (runtimePlatform === 'win32') {
            await runExternalCommand('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl])
            return toStrictJsonValue({ ok: true as const })
          }
          return toStrictJsonValue({
            ok: false as const,
            error: `当前平台 (${runtimePlatform}) 暂不支持浏览器打开链接。`
          })
        } catch (err) {
          return toStrictJsonValue({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle('workspace.copyText', async (input) => {
      await writeClipboardText(input?.text, clipboardExec, runtimePlatform)
      return toStrictJsonValue({ ok: true as const })
    })
  )

  const buildQuickSettings = async (): Promise<QuickSettingsSnapshot> => {
    const [settings, rawAliases] = await Promise.all([readSettings(orca), discoverAliasesFn()])
    currentSettings = settings
    const activeEnvName =
      currentState.status === 'unmapped-remote' || currentState.status === 'active'
        ? currentState.environmentName
        : null
    const { aliases: detectedSshAliases } = rankSshAliases(rawAliases, activeEnvName)
    return toStrictJsonValue({
      sshMappings: parseRemoteHostSshMap(settings.remoteHostSshMap),
      detectedSshAliases,
      defaultGroupMode: settings.defaultGroupMode,
      maxSessionsToScan: settings.maxSessionsToScan,
      showMissingFiles: settings.showMissingFiles
    })
  }

  disposables.push(
    orca.panels.handle('workspace.saveSshMapping', async (input: SaveSshMappingInput) => {
      const hostKey = typeof input?.hostKey === 'string' ? input.hostKey.trim() : ''
      const alias = typeof input?.alias === 'string' ? input.alias.trim() : ''
      if (!validateSshHostKey(hostKey)) {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'validation' as const,
          error: 'Host Key 不能为空，且不能包含 "=" 或换行/控制字符。'
        })
      }
      if (!validateSshAlias(alias)) {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'validation' as const,
          error: `SSH 别名 "${alias}" 无效（仅支持字母、数字、._@:- 且不能以 "-" 开头）。`
        })
      }

      if (!input.skipTest) {
        const testRes = await testRemoteSshAlias(alias, sshExec)
        if (!testRes.ok) {
          return toStrictJsonValue({
            ok: false as const,
            stage: 'ssh-test' as const,
            error: testRes.error
          })
        }
      }

      const settings = await readSettings(orca)
      const updatedMap = upsertRemoteSshMapping(settings.remoteHostSshMap, hostKey, alias)
      await orca.settings.set('remoteHostSshMap', updatedMap)
      const state = await evaluateState(lastContext, { emitState: true })
      return toStrictJsonValue({
        ok: true as const,
        hostKey,
        alias,
        state
      })
    })
  )

  disposables.push(
    orca.panels.handle('workspace.removeSshMapping', async (input: RemoveSshMappingInput) => {
      const hostKey = typeof input?.hostKey === 'string' ? input.hostKey.trim() : ''
      if (!hostKey) {
        throw createPluginError('invalid_params', 'hostKey is required.')
      }
      const settings = await readSettings(orca)
      const updatedMap = removeRemoteSshMapping(settings.remoteHostSshMap, hostKey)
      await orca.settings.set('remoteHostSshMap', updatedMap)
      const state = await evaluateState(lastContext, { emitState: true })
      return toStrictJsonValue({ ok: true as const, state })
    })
  )

  disposables.push(
    orca.panels.handle('workspace.autoDetectSshAlias', async (input?: AutoDetectSshAliasInput) => {
      if (!initialized || currentState.status !== 'unmapped-remote') {
        await evaluateState(undefined, { emitState: false })
      }
      if (currentState.status !== 'unmapped-remote') {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'unavailable' as const,
          testedCount: 0,
          reachableCount: 0,
          error: '当前工作区无需自动识别远程 SSH 主机。'
        })
      }
      if (input?.workspaceId && input.workspaceId !== currentState.workspaceId) {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'unavailable' as const,
          testedCount: 0,
          reachableCount: 0,
          error: '当前聚焦的工作区已切换，请刷新后重试。'
        })
      }

      const targetState = currentState
      const rawAliases = await discoverAliasesFn()
      const { aliases: rankedAliases } = rankSshAliases(rawAliases, targetState.environmentName)
      const candidates = rankedAliases.slice(0, 20)
      if (candidates.length === 0) {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'not-found' as const,
          testedCount: 0,
          reachableCount: 0,
          error: '本机 ~/.ssh/config 未发现可用的 Host 条目，请手动输入 SSH 别名或 user@host。'
        })
      }

      const concurrency = Math.min(6, candidates.length)
      const probeResults: Array<{ alias: string; reachable: boolean; exists: boolean }> = new Array(
        candidates.length
      )
      let cursor = 0

      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor < candidates.length) {
            const idx = cursor++
            const alias = candidates[idx]
            const probed = await probeRemoteWorkspacePath(alias, targetState.path, sshExec)
            probeResults[idx] = { alias, reachable: probed.reachable, exists: probed.exists }
          }
        })
      )

      const testedCount = probeResults.length
      const reachableCount = probeResults.filter((r) => r.reachable).length
      const matches = probeResults.filter((r) => r.exists).map((r) => r.alias)

      if (matches.length === 1) {
        const matchedAlias = matches[0]
        const hostKey = targetState.recommendedHostKey
        const settings = await readSettings(orca)
        const updatedMap = upsertRemoteSshMapping(settings.remoteHostSshMap, hostKey, matchedAlias)
        await orca.settings.set('remoteHostSshMap', updatedMap)
        const state = await evaluateState(lastContext, { emitState: true })
        return toStrictJsonValue({
          ok: true as const,
          hostKey,
          matchedAlias,
          testedCount,
          state
        })
      }

      if (matches.length > 1) {
        return toStrictJsonValue({
          ok: false as const,
          stage: 'ambiguous' as const,
          matches,
          testedCount,
          reachableCount,
          error: `检测到 ${matches.length} 台主机均包含该目录，请从下方高亮候选主机中任选一台绑定：`
        })
      }

      return toStrictJsonValue({
        ok: false as const,
        stage: 'not-found' as const,
        testedCount,
        reachableCount,
        error: `已探测 ~/.ssh/config 中 ${testedCount} 台主机（${reachableCount} 台可连通），但均未找到目录 ${targetState.path}。请手动输入 SSH 别名或 user@host。`
      })
    })
  )

  disposables.push(
    orca.panels.handle('workspace.getQuickSettings', async () => {
      return toStrictJsonValue(await buildQuickSettings())
    })
  )

  disposables.push(
    orca.panels.handle('workspace.updateQuickSettings', async (input: UpdateQuickSettingsInput) => {
      if (!input || typeof input !== 'object') {
        throw createPluginError('invalid_params', 'Settings payload must be an object.')
      }
      let scanSettingsChanged = false
      if (input.defaultGroupMode !== undefined) {
        if (
          input.defaultGroupMode !== 'time' &&
          input.defaultGroupMode !== 'topic' &&
          input.defaultGroupMode !== 'session'
        ) {
          throw createPluginError('invalid_params', 'defaultGroupMode must be time, topic, or session.')
        }
        await orca.settings.set('defaultGroupMode', input.defaultGroupMode)
      }
      if (input.maxSessionsToScan !== undefined) {
        if (
          typeof input.maxSessionsToScan !== 'number' ||
          !Number.isInteger(input.maxSessionsToScan) ||
          input.maxSessionsToScan < 1 ||
          input.maxSessionsToScan > 50
        ) {
          throw createPluginError('invalid_params', 'maxSessionsToScan must be an integer between 1 and 50.')
        }
        await orca.settings.set('maxSessionsToScan', input.maxSessionsToScan)
        scanSettingsChanged = true
      }
      if (input.showMissingFiles !== undefined) {
        if (typeof input.showMissingFiles !== 'boolean') {
          throw createPluginError('invalid_params', 'showMissingFiles must be a boolean.')
        }
        await orca.settings.set('showMissingFiles', input.showMissingFiles)
        scanSettingsChanged = true
      }

      const [settings, state] = await Promise.all([
        buildQuickSettings(),
        evaluateState(lastContext, { emitState: true })
      ])
      if (scanSettingsChanged && state.status === 'active') {
        orca.panels.post('workspace.filesChanged', {
          workspaceId: state.workspaceId,
          reason: 'settings'
        })
      }
      return toStrictJsonValue({ settings, state })
    })
  )

  void evaluateState(undefined, { emitState: false }).catch((err) => {
    orca.log(`Initial workspace resolution failed: ${String(err)}`)
  })

  return () => {
    disposed = true
    stopWatchers()
    pairedResolver.clearCache()
    allowedReadPaths.clear()
    pinnedNotePaths.clear()
    for (const d of disposables.splice(0)) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeTeardown) {
    activeTeardown()
    activeTeardown = null
  }
  activeTeardown = activateWithDeps(orca)
}

export function deactivate(): void {
  if (activeTeardown) {
    activeTeardown()
    activeTeardown = null
  }
}
