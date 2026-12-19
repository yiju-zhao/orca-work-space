import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { validateSshAlias } from './group-matcher'

export type ResolvedWorkspaceEntry = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId: string | null
  runtimeHostId?: string | null
  environmentName?: string | null
}

export type CliExecFileFn = (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => unknown

type OrcaEnvironmentRow = {
  id: string
  name?: string | null
  runtimeId?: string | null
  lastUsedAt?: number | null
}

type OrcaWorktreePsRow = {
  workspaceKind?: string | null
  worktreeId?: string | null
  hostId?: string | null
  repo?: string | null
  path?: string | null
  branch?: string | null
  displayName?: string | null
  bot?: string | null
  environment?: { id?: string | null; name?: string | null } | null
}

const SAFE_ENV_ID_RE = /^[A-Za-z0-9._:-]+$/
const DEFAULT_CACHE_TTL_MS = 30_000

const MAC_APP_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'
const EXTRA_ORCA_BINS = ['/opt/homebrew/bin/orca', '/usr/local/bin/orca']

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveOrcaCliCommand(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) {
    return fromEnv
  }
  if (process.platform === 'darwin' && isExecutableFile(MAC_APP_ORCA_BIN)) {
    return MAC_APP_ORCA_BIN
  }
  for (const bin of EXTRA_ORCA_BINS) {
    if (isExecutableFile(bin)) {
      return bin
    }
  }
  return 'orca'
}

export function isValidEnvironmentSelector(selector: string): boolean {
  return (
    typeof selector === 'string' &&
    selector.length > 0 &&
    selector.length <= 128 &&
    !selector.startsWith('-') &&
    SAFE_ENV_ID_RE.test(selector)
  )
}

/**
 * Matches a focused workspaceId against a workspace list, supporting both exact ID matches
 * and canonicalized paired-server ID formats (e.g. `runtime:<env>::folder:<uuid>` <-> `folder:<uuid>`).
 */
export function findFocusedWorkspace<T extends { id: string }>(
  workspaceId: string,
  workspaces: readonly T[]
): T | null {
  if (!workspaceId) {
    return null
  }
  const exact = workspaces.find((w) => w.id === workspaceId)
  if (exact) {
    return exact
  }
  const suffixMatches = workspaces.filter(
    (w) => w.id.endsWith(`::${workspaceId}`) || workspaceId.endsWith(`::${w.id}`)
  )
  if (suffixMatches.length === 1) {
    return suffixMatches[0]
  }
  return null
}

function runOrcaCliJson<T>(
  args: readonly string[],
  execFileImpl: CliExecFileFn,
  orcaCommand: string
): Promise<T | null> {
  return new Promise((resolve) => {
    execFileImpl(
      orcaCommand,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: 10_000, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !stdout) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as { ok?: boolean; result?: T }
          if (parsed && parsed.ok && parsed.result) {
            resolve(parsed.result)
            return
          }
          resolve(null)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

function normalizeWorktreePsRow(
  row: OrcaWorktreePsRow,
  env: OrcaEnvironmentRow
): ResolvedWorkspaceEntry | null {
  const id = typeof row.worktreeId === 'string' ? row.worktreeId.trim() : ''
  const wsPath = typeof row.path === 'string' ? row.path.trim() : ''
  if (!id || !wsPath) {
    return null
  }
  const envId = (row.environment?.id || env.id || '').trim()
  const envName = (row.environment?.name || env.name || '').trim() || null
  const runtimeId = typeof env.runtimeId === 'string' && env.runtimeId.trim() ? env.runtimeId.trim() : null

  const rawHostId = typeof row.hostId === 'string' ? row.hostId.trim() : ''
  const isRemoteHostAlready = Boolean(rawHostId && rawHostId !== 'local')
  const hostId = isRemoteHostAlready ? rawHostId : envId ? `runtime:${envId}` : null
  const runtimeHostId = runtimeId ? `runtime:${runtimeId}` : null

  const kind: 'folder' | 'worktree' =
    row.workspaceKind === 'folder-workspace' || row.workspaceKind === 'folder'
      ? 'folder'
      : 'worktree'

  const name =
    (typeof row.displayName === 'string' && row.displayName.trim()) ||
    (typeof row.bot === 'string' && row.bot.trim()) ||
    wsPath.split('/').pop() ||
    'Work Space'

  return {
    id,
    kind,
    name,
    project: typeof row.repo === 'string' && row.repo.trim() ? row.repo.trim() : null,
    path: wsPath,
    branch: typeof row.branch === 'string' && row.branch.trim() ? row.branch.trim() : null,
    hostId,
    runtimeHostId,
    environmentName: envName
  }
}

export function buildSuggestedSshMappings(
  hostId: string,
  environmentName?: string | null
): { suggestedMapping: string; alternateMapping?: string } {
  const cleanEnv = environmentName?.trim() || ''
  const aliasHint = cleanEnv && validateSshAlias(cleanEnv) ? cleanEnv : 'mac-mini'
  const primary = `${hostId}=${aliasHint}`
  if (cleanEnv && cleanEnv !== hostId) {
    return {
      suggestedMapping: primary,
      alternateMapping: `${cleanEnv}=${aliasHint}`
    }
  }
  return { suggestedMapping: primary }
}

export type PairedWorkspaceResolver = {
  resolve(workspaceId: string, options?: { forceRefresh?: boolean }): Promise<ResolvedWorkspaceEntry | null>
  listEnvironmentWorkspaces(
    envSelector: string,
    options?: { forceRefresh?: boolean }
  ): Promise<ResolvedWorkspaceEntry[]>
  clearCache(): void
}

export function createPairedWorkspaceResolver(
  options: {
    execFileImpl?: CliExecFileFn
    orcaCommand?: string
    cacheTtlMs?: number
    now?: () => number
  } = {}
): PairedWorkspaceResolver {
  const execFileImpl = options.execFileImpl ?? (execFile as unknown as CliExecFileFn)
  const orcaCommand = options.orcaCommand ?? resolveOrcaCliCommand()
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const now = options.now ?? (() => Date.now())

  let envCache: { expiresAt: number; envs: OrcaEnvironmentRow[] } | null = null
  const envWorkspacesCache = new Map<string, { expiresAt: number; rows: ResolvedWorkspaceEntry[] }>()

  const getEnvironments = async (forceRefresh: boolean): Promise<OrcaEnvironmentRow[]> => {
    const t = now()
    if (!forceRefresh && envCache && envCache.expiresAt > t) {
      return envCache.envs
    }
    const res = await runOrcaCliJson<{ environments?: OrcaEnvironmentRow[] }>(
      ['environment', 'list', '--json'],
      execFileImpl,
      orcaCommand
    )
    const raw = Array.isArray(res?.environments) ? res.environments : []
    const valid = raw
      .filter((e): e is OrcaEnvironmentRow => Boolean(e && typeof e.id === 'string' && isValidEnvironmentSelector(e.id)))
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))

    envCache = { expiresAt: t + cacheTtlMs, envs: valid }
    return valid
  }

  const getEnvironmentWorkspaces = async (
    env: OrcaEnvironmentRow,
    forceRefresh: boolean
  ): Promise<ResolvedWorkspaceEntry[]> => {
    const t = now()
    const cached = envWorkspacesCache.get(env.id)
    if (!forceRefresh && cached && cached.expiresAt > t) {
      return cached.rows
    }
    const res = await runOrcaCliJson<{ worktrees?: OrcaWorktreePsRow[] }>(
      ['worktree', 'ps', '--environment', env.id, '--limit', '200', '--json'],
      execFileImpl,
      orcaCommand
    )
    const rawRows = Array.isArray(res?.worktrees) ? res.worktrees : []
    const normalized: ResolvedWorkspaceEntry[] = []
    for (const row of rawRows) {
      const entry = normalizeWorktreePsRow(row, env)
      if (entry) {
        normalized.push(entry)
      }
    }
    envWorkspacesCache.set(env.id, { expiresAt: t + cacheTtlMs, rows: normalized })
    return normalized
  }

  return {
    async resolve(
      workspaceId: string,
      resolveOptions: { forceRefresh?: boolean } = {}
    ): Promise<ResolvedWorkspaceEntry | null> {
      if (!workspaceId) {
        return null
      }
      const force = Boolean(resolveOptions.forceRefresh)
      const t = now()

      // Fast path: search already-warm environment caches first unless forceRefresh is requested.
      if (!force) {
        for (const cached of envWorkspacesCache.values()) {
          if (cached.expiresAt > t) {
            const hit = findFocusedWorkspace(workspaceId, cached.rows)
            if (hit) {
              return hit
            }
          }
        }
      }

      const envs = await getEnvironments(force)
      for (const env of envs) {
        const rows = await getEnvironmentWorkspaces(env, force)
        const hit = findFocusedWorkspace(workspaceId, rows)
        if (hit) {
          return hit
        }
      }
      return null
    },
    async listEnvironmentWorkspaces(
      envSelector: string,
      listOptions: { forceRefresh?: boolean } = {}
    ): Promise<ResolvedWorkspaceEntry[]> {
      const clean = typeof envSelector === 'string' ? envSelector.trim() : ''
      if (!clean || !isValidEnvironmentSelector(clean)) {
        return []
      }
      const force = Boolean(listOptions.forceRefresh)
      const envs = await getEnvironments(force)
      const matchedEnv = envs.find(
        (e) => e.id === clean || e.name === clean || e.runtimeId === clean
      )
      const targetEnv: OrcaEnvironmentRow = matchedEnv ?? { id: clean, name: clean }
      return getEnvironmentWorkspaces(targetEnv, force)
    },
    clearCache() {
      envCache = null
      envWorkspacesCache.clear()
    }
  }
}
