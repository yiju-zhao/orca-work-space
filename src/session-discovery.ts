import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  detectGroupTranscript,
  extractMentionsFromText,
  extractUrlsFromText,
  parseTranscriptMessages
} from './mention-extractor'
import {
  isValidEnvironmentSelector,
  resolveOrcaCliCommand,
  type CliExecFileFn
} from './paired-resolver'
import {
  classifyFileCategory,
  deriveUrlDisplayName,
  expandTildePath,
  formatDisplayPath,
  formatUrlDisplayPath,
  isEditableExtension,
  isSensitiveCredentialPath,
  isWithinEditableRoots
} from './path-safety'
import type {
  ListMentionsResult,
  MentionProvenance,
  MentionedFileEntry,
  SessionSummary,
  WorkspaceRole
} from './protocol'

export const SEARCH_MENTION_QUERY =
  'file md py ts js json html png jpg svg pdf csv yaml txt drawio dbml Users home http https'

export const FALLBACK_SEARCH_QUERY = 'a e i o u the is to 的 了 在 是'

export const MAX_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024
export const MAX_RETURNED_FILES = 300
export const MAX_MENTIONS_PER_FILE = 10
export const MAX_SNIPPET_CHARS = 180

type OrcaSearchHit = {
  agent?: string
  sessionId?: string
  title?: string
  cwd?: string | null
  updatedAt?: string | null
  messageCount?: number
  source?: {
    presence?: string
    filePath?: string | null
  } | null
}

export type DiscoverMentionsOptions = {
  workspaceId: string
  workspaceName: string
  workspacePath: string
  workspaceRole: WorkspaceRole
  editableRootDirs: readonly string[]
  maxSessions: number
  maxFiles?: number
  pinnedNotePaths?: ReadonlySet<string>
  execFileImpl?: CliExecFileFn
  orcaCommand?: string
  homeDir?: string
}

export type DiscoverMentionsOutput = {
  result: ListMentionsResult
  allowedReadPaths: Set<string>
  transcriptPaths: string[]
}

function runOrcaSearch(
  args: readonly string[],
  execFileImpl: CliExecFileFn,
  orcaCommand: string
): Promise<OrcaSearchHit[]> {
  return new Promise((resolve) => {
    execFileImpl(
      orcaCommand,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: 12_000, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !stdout) {
          resolve([])
          return
        }
        try {
          const parsed = JSON.parse(stdout) as {
            ok?: boolean
            result?: { hits?: OrcaSearchHit[] }
          }
          if (parsed && parsed.ok && Array.isArray(parsed.result?.hits)) {
            resolve(parsed.result.hits)
            return
          }
          resolve([])
        } catch {
          resolve([])
        }
      }
    )
  })
}

export function readTranscriptTailSync(filePath: string, maxBytes: number = MAX_TRANSCRIPT_TAIL_BYTES): string {
  const st = fs.statSync(filePath)
  if (!st.isFile() || st.size === 0) {
    return ''
  }
  if (st.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8')
  }
  const offset = st.size - maxBytes
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, offset)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } finally {
    fs.closeSync(fd)
  }
}

export function resolveEditableRealRootsSync(
  workspacePath: string,
  extraRoots: readonly string[],
  homeDir: string = os.homedir()
): string[] {
  const candidates = [
    workspacePath,
    path.join(homeDir, '.orca', 'bots'),
    ...extraRoots.map((r) => expandTildePath(r, homeDir))
  ]
  const realRoots = new Set<string>()
  for (const cand of candidates) {
    if (!cand || !cand.trim()) {
      continue
    }
    try {
      const rp = fs.realpathSync(cand)
      if (fs.statSync(rp).isDirectory()) {
        realRoots.add(rp)
      }
    } catch {
      // Ignore non-existent optional editable root directories.
    }
  }
  return Array.from(realRoots)
}

function compareIsoDesc(a: string | null, b: string | null): number {
  if (a === b) {
    return 0
  }
  if (!a) {
    return 1
  }
  if (!b) {
    return -1
  }
  return b.localeCompare(a)
}

function mergeHits(target: Map<string, OrcaSearchHit>, hits: readonly OrcaSearchHit[]): void {
  for (const hit of hits) {
    const filePath = hit.source?.presence === 'present' ? hit.source.filePath?.trim() || '' : ''
    const key = filePath || hit.sessionId?.trim() || ''
    if (!key) {
      continue
    }
    const existing = target.get(key)
    if (!existing || compareIsoDesc(hit.updatedAt ?? null, existing.updatedAt ?? null) < 0) {
      target.set(key, hit)
    }
  }
}

export type PreDiscoveredSearchHit = {
  agent: string
  sessionId: string
  title: string
  cwd: string | null
  updatedAt: string | null
}

export type PairedSearchOptions = {
  environmentSelector: string
  workspaceName: string
  workspacePath: string
  workspaceRole: WorkspaceRole
  maxSessions: number
  execFileImpl?: CliExecFileFn
  orcaCommand?: string
}

export async function searchPairedEnvironmentHits(
  options: PairedSearchOptions
): Promise<PreDiscoveredSearchHit[]> {
  const envSel = options.environmentSelector.trim()
  if (!isValidEnvironmentSelector(envSel)) {
    return []
  }
  const execFileImpl = options.execFileImpl ?? (execFile as unknown as CliExecFileFn)
  const orcaCommand = options.orcaCommand ?? resolveOrcaCliCommand()
  const maxSessions = Math.max(1, Math.min(50, options.maxSessions))
  const primaryLimit = String(Math.min(100, maxSessions * 2))
  const envFlags = ['--environment', envSel]
  const pathFlags = ['--path', options.workspacePath]

  const deduped = new Map<string, OrcaSearchHit>()
  const addBySessionId = (hits: readonly OrcaSearchHit[]): void => {
    for (const hit of hits) {
      const sid = hit.sessionId?.trim() || ''
      if (!sid) {
        continue
      }
      const existing = deduped.get(sid)
      if (!existing || compareIsoDesc(hit.updatedAt ?? null, existing.updatedAt ?? null) < 0) {
        deduped.set(sid, hit)
      }
    }
  }

  if (options.workspaceRole === 'group') {
    const cleanGroupName = options.workspaceName.trim().replace(/^Group\s*\|\s*/i, '')
    const queries: Promise<OrcaSearchHit[]>[] = [
      runOrcaSearch(
        [
          'search',
          SEARCH_MENTION_QUERY,
          '--fresh',
          ...envFlags,
          ...pathFlags,
          '--sort',
          'newest',
          '--limit',
          primaryLimit,
          '--json'
        ],
        execFileImpl,
        orcaCommand
      )
    ]
    if (cleanGroupName) {
      queries.push(
        runOrcaSearch(
          [
            'search',
            `Group | ${cleanGroupName}`,
            '--fresh',
            ...envFlags,
            '--sort',
            'newest',
            '--limit',
            primaryLimit,
            '--json'
          ],
          execFileImpl,
          orcaCommand
        ),
        runOrcaSearch(
          [
            'search',
            cleanGroupName,
            '--fresh',
            ...envFlags,
            '--sort',
            'newest',
            '--limit',
            primaryLimit,
            '--json'
          ],
          execFileImpl,
          orcaCommand
        )
      )
    }
    const results = await Promise.all(queries)
    for (const hits of results) {
      addBySessionId(hits)
    }
  } else {
    const primaryHits = await runOrcaSearch(
      [
        'search',
        SEARCH_MENTION_QUERY,
        '--fresh',
        ...envFlags,
        ...pathFlags,
        '--sort',
        'newest',
        '--limit',
        primaryLimit,
        '--json'
      ],
      execFileImpl,
      orcaCommand
    )
    addBySessionId(primaryHits)

    if (deduped.size < maxSessions) {
      const fallbackHits = await runOrcaSearch(
        [
          'search',
          FALLBACK_SEARCH_QUERY,
          '--fresh',
          ...envFlags,
          ...pathFlags,
          '--sort',
          'newest',
          '--limit',
          String(maxSessions),
          '--json'
        ],
        execFileImpl,
        orcaCommand
      )
      addBySessionId(fallbackHits)
    }
  }

  const limit = options.workspaceRole === 'group' ? maxSessions * 3 : maxSessions
  return Array.from(deduped.values())
    .sort((a, b) => compareIsoDesc(a.updatedAt ?? null, b.updatedAt ?? null))
    .slice(0, limit)
    .map((h) => ({
      agent: typeof h.agent === 'string' && h.agent.trim() ? h.agent.trim() : 'agent',
      sessionId: (h.sessionId ?? '').trim(),
      title: typeof h.title === 'string' && h.title.trim() ? h.title.trim() : '对话',
      cwd: typeof h.cwd === 'string' && h.cwd.trim() ? h.cwd.trim() : null,
      updatedAt: typeof h.updatedAt === 'string' && h.updatedAt.trim() ? h.updatedAt.trim() : null
    }))
}

export async function discoverLocalMentions(
  options: DiscoverMentionsOptions
): Promise<DiscoverMentionsOutput> {
  const execFileImpl = options.execFileImpl ?? (execFile as unknown as CliExecFileFn)
  const orcaCommand = options.orcaCommand ?? resolveOrcaCliCommand()
  const homeDir = options.homeDir ?? os.homedir()
  const maxSessions = Math.max(1, Math.min(50, options.maxSessions))

  const normWorkspacePath = path.posix.normalize(options.workspacePath.replace(/\\/g, '/'))
  let realWorkspacePath = normWorkspacePath
  try {
    realWorkspacePath = fs.realpathSync(options.workspacePath)
  } catch {
    // Keep normalized path if workspace root cannot be realpath'd.
  }

  const searchPaths =
    realWorkspacePath !== options.workspacePath
      ? [options.workspacePath, realWorkspacePath]
      : [options.workspacePath]

  const pathFlags: string[] = []
  for (const sp of searchPaths) {
    pathFlags.push('--path', sp)
  }

  const dedupedHits = new Map<string, OrcaSearchHit>()
  const primaryLimit = String(Math.min(100, maxSessions * 2))

  if (options.workspaceRole === 'group') {
    const cleanGroupName = options.workspaceName.trim().replace(/^Group\s*\|\s*/i, '')
    const queries: Promise<OrcaSearchHit[]>[] = [
      runOrcaSearch(
        ['search', SEARCH_MENTION_QUERY, '--fresh', ...pathFlags, '--sort', 'newest', '--limit', primaryLimit, '--json'],
        execFileImpl,
        orcaCommand
      )
    ]
    if (cleanGroupName) {
      queries.push(
        runOrcaSearch(
          ['search', `Group | ${cleanGroupName}`, '--fresh', '--sort', 'newest', '--limit', primaryLimit, '--json'],
          execFileImpl,
          orcaCommand
        )
      )
      queries.push(
        runOrcaSearch(
          ['search', cleanGroupName, '--fresh', '--sort', 'newest', '--limit', primaryLimit, '--json'],
          execFileImpl,
          orcaCommand
        )
      )
    }
    const batch = await Promise.all(queries)
    for (const list of batch) {
      mergeHits(dedupedHits, list)
    }
  } else {
    const primaryHits = await runOrcaSearch(
      ['search', SEARCH_MENTION_QUERY, '--fresh', ...pathFlags, '--sort', 'newest', '--limit', primaryLimit, '--json'],
      execFileImpl,
      orcaCommand
    )
    mergeHits(dedupedHits, primaryHits)

    // Tier 2 fallback: catch sessions that mainly used Chinese prose or write_file tool calls.
    if (dedupedHits.size < maxSessions) {
      const fallbackHits = await runOrcaSearch(
        ['search', FALLBACK_SEARCH_QUERY, ...pathFlags, '--sort', 'newest', '--limit', String(maxSessions), '--json'],
        execFileImpl,
        orcaCommand
      )
      mergeHits(dedupedHits, fallbackHits)
    }
  }

  const candidateHits = Array.from(dedupedHits.values())
    .sort((a, b) => compareIsoDesc(a.updatedAt ?? null, b.updatedAt ?? null))
    .slice(0, options.workspaceRole === 'group' ? maxSessions * 3 : maxSessions)

  const editableRealRoots = resolveEditableRealRootsSync(
    options.workspacePath,
    options.editableRootDirs,
    homeDir
  )

  const fileExistsCache = new Map<string, boolean>()
  const fileExistsSync = (absPath: string): boolean => {
    const cached = fileExistsCache.get(absPath)
    if (cached !== undefined) {
      return cached
    }
    let ok = false
    try {
      ok = fs.statSync(absPath).isFile()
    } catch {
      ok = false
    }
    fileExistsCache.set(absPath, ok)
    return ok
  }

  type FileAggregate = {
    path: string
    mentionCount: number
    lastMentionedAt: string | null
    lineStart?: number
    lineEnd?: number
    mentions: MentionProvenance[]
    pinnedNote: boolean
  }

  type UrlAggregate = {
    url: string
    label: string | null
    labelTimestamp: string | null
    mentionCount: number
    lastMentionedAt: string | null
    mentions: MentionProvenance[]
  }

  const aggregates = new Map<string, FileAggregate>()
  const urlAggregates = new Map<string, UrlAggregate>()
  const sessionSummaries: SessionSummary[] = []
  const transcriptPaths: string[] = []
  let scannedSessions = 0

  const recordUrl = (
    normalizedUrl: string,
    provenance: MentionProvenance,
    label?: string
  ): void => {
    let entry = urlAggregates.get(normalizedUrl)
    if (!entry) {
      entry = {
        url: normalizedUrl,
        label: null,
        labelTimestamp: null,
        mentionCount: 0,
        lastMentionedAt: null,
        mentions: []
      }
      urlAggregates.set(normalizedUrl, entry)
    }
    entry.mentionCount += 1
    if (
      provenance.timestamp &&
      (!entry.lastMentionedAt || provenance.timestamp > entry.lastMentionedAt)
    ) {
      entry.lastMentionedAt = provenance.timestamp
    }
    if (
      label &&
      (!entry.label ||
        (provenance.timestamp &&
          (!entry.labelTimestamp || provenance.timestamp >= entry.labelTimestamp)))
    ) {
      entry.label = label
      entry.labelTimestamp = provenance.timestamp
    }
    entry.mentions.push(provenance)
  }

  const canonicalizeFilePath = (absPath: string): string => {
    try {
      return fs.realpathSync(absPath)
    } catch {
      return path.posix.normalize(absPath.replace(/\\/g, '/'))
    }
  }

  const recordFile = (
    absPath: string,
    provenance: MentionProvenance | null,
    opts: { lineStart?: number; lineEnd?: number; pinnedNote?: boolean } = {}
  ): void => {
    const canonical = canonicalizeFilePath(absPath)
    let entry = aggregates.get(canonical)
    if (!entry) {
      entry = {
        path: canonical,
        mentionCount: 0,
        lastMentionedAt: null,
        mentions: [],
        pinnedNote: Boolean(opts.pinnedNote)
      }
      if (opts.lineStart !== undefined) {
        entry.lineStart = opts.lineStart
      }
      if (opts.lineEnd !== undefined) {
        entry.lineEnd = opts.lineEnd
      }
      aggregates.set(canonical, entry)
    }
    if (opts.pinnedNote) {
      entry.pinnedNote = true
    }
    if (opts.lineStart !== undefined && entry.lineStart === undefined) {
      entry.lineStart = opts.lineStart
      if (opts.lineEnd !== undefined) {
        entry.lineEnd = opts.lineEnd
      }
    }
    if (provenance) {
      entry.mentionCount += 1
      if (
        provenance.timestamp &&
        (!entry.lastMentionedAt || provenance.timestamp > entry.lastMentionedAt)
      ) {
        entry.lastMentionedAt = provenance.timestamp
      }
      entry.mentions.push(provenance)
    }
  }

  for (const hit of candidateHits) {
    if (scannedSessions >= maxSessions) {
      break
    }
    const transcriptPath = hit.source?.presence === 'present' ? hit.source.filePath?.trim() || '' : ''
    if (!transcriptPath) {
      continue
    }

    let rawJsonl = ''
    try {
      rawJsonl = readTranscriptTailSync(transcriptPath)
    } catch {
      continue
    }
    if (!rawJsonl) {
      continue
    }

    const messages = parseTranscriptMessages(rawJsonl)
    let speakerForAssistant = hit.agent || 'assistant'
    let groupBotSpeaker: string | null = null

    if (options.workspaceRole === 'group') {
      const hitCwd = hit.cwd ? path.posix.normalize(hit.cwd.replace(/\\/g, '/')) : ''
      const isDirectGroupCwd = Boolean(
        hitCwd && (hitCwd === normWorkspacePath || hitCwd === realWorkspacePath)
      )
      // Check raw user prompt text (before stripping headers) so group preambles are never missed.
      const combinedRawUserText = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.rawUserText ?? m.text)
        .join('\n')
      const detection = detectGroupTranscript(combinedRawUserText, options.workspaceName)
      if (!detection.matched && !isDirectGroupCwd) {
        continue
      }
      if (detection.botSpeaker) {
        groupBotSpeaker = detection.botSpeaker
        speakerForAssistant = detection.botSpeaker
      }
    }

    scannedSessions += 1
    transcriptPaths.push(transcriptPath)

    const sessionId = hit.sessionId || transcriptPath
    const sessionTitle = hit.title?.trim() || '对话'
    const msgWorkspaceBase = hit.cwd?.trim() || options.workspacePath
    let sessionMentionCount = 0

    for (const msg of messages) {
      const extracted = extractMentionsFromText(msg.text, {
        workspacePath: msgWorkspaceBase,
        homeDir,
        fileExistsSync,
        toolFilePaths: msg.toolFilePaths
      })
      for (const item of extracted) {
        sessionMentionCount += 1
        recordFile(
          item.absPath,
          {
            sessionId,
            sessionTitle,
            speaker: msg.role === 'user' ? 'User' : speakerForAssistant,
            role: msg.role,
            timestamp: msg.timestamp ?? hit.updatedAt ?? null,
            snippet: item.snippet.slice(0, MAX_SNIPPET_CHARS)
          },
          {
            ...(item.lineStart !== undefined ? { lineStart: item.lineStart } : {}),
            ...(item.lineEnd !== undefined ? { lineEnd: item.lineEnd } : {})
          }
        )
      }

      const extractedUrls = extractUrlsFromText(msg.text)
      for (const u of extractedUrls) {
        sessionMentionCount += 1
        recordUrl(
          u.normalizedUrl,
          {
            sessionId,
            sessionTitle,
            speaker: msg.role === 'user' ? 'User' : speakerForAssistant,
            role: msg.role,
            timestamp: msg.timestamp ?? hit.updatedAt ?? null,
            snippet: u.snippet.slice(0, MAX_SNIPPET_CHARS)
          },
          u.label
        )
      }
    }

    sessionSummaries.push({
      sessionId,
      title: sessionTitle,
      agent: hit.agent || 'agent',
      speaker: groupBotSpeaker,
      updatedAt: hit.updatedAt ?? null,
      mentionCount: sessionMentionCount
    })
  }

  // Always include existing workspace-root NOTES.md and any notes created via "新建笔记" in this session.
  const pinnedCandidates = new Set<string>(options.pinnedNotePaths ?? [])
  const rootNotesPath = path.join(realWorkspacePath, 'NOTES.md')
  if (fileExistsSync(rootNotesPath)) {
    pinnedCandidates.add(rootNotesPath)
  }
  for (const notePath of pinnedCandidates) {
    if (fileExistsSync(notePath)) {
      let mtimeIso: string | null = null
      try {
        mtimeIso = new Date(fs.statSync(notePath).mtimeMs).toISOString()
      } catch {
        mtimeIso = null
      }
      recordFile(notePath, null, { pinnedNote: true })
      const canon = canonicalizeFilePath(notePath)
      const agg = aggregates.get(canon)
      if (agg && !agg.lastMentionedAt && mtimeIso) {
        agg.lastMentionedAt = mtimeIso
      }
    }
  }

  const files: MentionedFileEntry[] = []
  const allowedReadPaths = new Set<string>()

  for (const agg of aggregates.values()) {
    const protectedFlag = isSensitiveCredentialPath(agg.path, homeDir)
    let exists = false
    let size: number | null = null
    let mtimeMs: number | null = null
    let isSymlink = false
    let resolvedReal = agg.path

    let isDir = false
    try {
      const lst = fs.lstatSync(agg.path)
      isSymlink = lst.isSymbolicLink()
      const st = fs.statSync(agg.path)
      if (st.isDirectory()) {
        isDir = true
      } else if (st.isFile()) {
        exists = true
        size = st.size
        mtimeMs = st.mtimeMs
        resolvedReal = fs.realpathSync(agg.path)
      }
    } catch {
      exists = false
    }
    if (isDir) {
      continue
    }

    const name = path.posix.basename(agg.path.replace(/\\/g, '/'))
    const ext = path.posix.extname(name).toLowerCase()
    const category = classifyFileCategory(ext)
    const display = formatDisplayPath(resolvedReal, realWorkspacePath, homeDir)

    const canEdit =
      exists &&
      !protectedFlag &&
      !isSymlink &&
      isEditableExtension(ext) &&
      isWithinEditableRoots(resolvedReal, editableRealRoots, path.sep)

    if (exists && !protectedFlag) {
      allowedReadPaths.add(resolvedReal)
      allowedReadPaths.add(agg.path)
    }

    const seenSessionIds = new Set<string>()
    const recentMentions: MentionProvenance[] = []
    for (const m of [...agg.mentions].sort((a, b) => compareIsoDesc(a.timestamp, b.timestamp))) {
      if (m.sessionId && seenSessionIds.has(m.sessionId)) {
        continue
      }
      if (m.sessionId) {
        seenSessionIds.add(m.sessionId)
      }
      recentMentions.push({
        sessionId: m.sessionId,
        sessionTitle: m.sessionTitle,
        speaker: m.speaker,
        role: m.role,
        timestamp: m.timestamp,
        snippet: m.snippet.slice(0, MAX_SNIPPET_CHARS)
      })
      if (recentMentions.length >= MAX_MENTIONS_PER_FILE) {
        break
      }
    }

    const fileEntry: MentionedFileEntry = {
      entryKind: 'file',
      path: resolvedReal,
      displayPath: display.displayPath,
      name,
      ext,
      category,
      exists,
      size,
      mtimeMs,
      canEdit,
      canOpenInOrcaEditor: false,
      protected: protectedFlag,
      pinnedNote: agg.pinnedNote,
      inWorkspace: display.inWorkspace,
      relPathInWorkspace: display.relPathInWorkspace,
      mentionCount: agg.mentionCount,
      lastMentionedAt: agg.lastMentionedAt,
      mentions: recentMentions
    }
    if (agg.lineStart !== undefined) {
      fileEntry.lineStart = agg.lineStart
    }
    if (agg.lineEnd !== undefined) {
      fileEntry.lineEnd = agg.lineEnd
    }
    files.push(fileEntry)
  }

  for (const agg of urlAggregates.values()) {
    const seenSessionIds = new Set<string>()
    const recentMentions: MentionProvenance[] = []
    for (const m of [...agg.mentions].sort((a, b) => compareIsoDesc(a.timestamp, b.timestamp))) {
      if (m.sessionId && seenSessionIds.has(m.sessionId)) {
        continue
      }
      if (m.sessionId) {
        seenSessionIds.add(m.sessionId)
      }
      recentMentions.push({
        sessionId: m.sessionId,
        sessionTitle: m.sessionTitle,
        speaker: m.speaker,
        role: m.role,
        timestamp: m.timestamp,
        snippet: m.snippet.slice(0, MAX_SNIPPET_CHARS)
      })
      if (recentMentions.length >= MAX_MENTIONS_PER_FILE) {
        break
      }
    }

    files.push({
      entryKind: 'url',
      path: agg.url,
      displayPath: formatUrlDisplayPath(agg.url),
      name: agg.label || deriveUrlDisplayName(agg.url),
      ext: '',
      category: 'url',
      exists: true,
      size: null,
      mtimeMs: null,
      canEdit: false,
      canOpenInOrcaEditor: false,
      protected: false,
      pinnedNote: false,
      inWorkspace: false,
      relPathInWorkspace: null,
      mentionCount: agg.mentionCount,
      lastMentionedAt: agg.lastMentionedAt,
      mentions: recentMentions
    })
  }

  const compareMentionFiles = (a: MentionedFileEntry, b: MentionedFileEntry): number => {
    if (a.pinnedNote !== b.pinnedNote) {
      return a.pinnedNote ? -1 : 1
    }
    const tsCmp = compareIsoDesc(a.lastMentionedAt, b.lastMentionedAt)
    if (tsCmp !== 0) {
      return tsCmp
    }
    if (a.mentionCount !== b.mentionCount) {
      return b.mentionCount - a.mentionCount
    }
    return a.name.localeCompare(b.name)
  }

  files.sort(compareMentionFiles)

  const maxFiles =
    typeof options.maxFiles === 'number' && Number.isInteger(options.maxFiles) && options.maxFiles > 0
      ? options.maxFiles
      : MAX_RETURNED_FILES

  let boundedFiles = files
  if (files.length > maxFiles) {
    // Prioritize existing files before missing/deleted paths so stale mentions never evict real files.
    const existingFiles = files.filter((f) => f.exists)
    const missingFiles = files.filter((f) => !f.exists)
    const keptExisting = existingFiles.slice(0, maxFiles)
    const remainingSlots = Math.max(0, maxFiles - keptExisting.length)
    const keptMissing = remainingSlots > 0 ? missingFiles.slice(0, remainingSlots) : []
    boundedFiles = [...keptExisting, ...keptMissing].sort(compareMentionFiles)
  }

  return {
    result: {
      workspaceId: options.workspaceId,
      files: boundedFiles,
      sessions: sessionSummaries,
      scannedSessions,
      truncated: dedupedHits.size > scannedSessions || files.length > maxFiles,
      hiddenMissingCount: 0
    },
    allowedReadPaths,
    transcriptPaths
  }
}
