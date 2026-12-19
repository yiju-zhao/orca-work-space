import type { FileGroupMode, WorkspaceRole } from './protocol'

export const DEFAULT_GROUP_MODE: FileGroupMode = 'time'
export const DEFAULT_MAX_SESSIONS_TO_SCAN = 15

const GROUP_PATH_MARKER = '/.orca/bots/group-'
const BOT_PATH_MARKER = '/.orca/bots/'
const SSH_ALIAS_RE = /^[A-Za-z0-9._@:-]+$/
const HOST_KEY_CTRL_RE = /[\x00-\x1f\x7f]/

export type RemoteHostSshEntry = {
  key: string
  alias: string
}

export type ResolvedSshMapping =
  | { kind: 'mapped'; key: string; alias: string }
  | { kind: 'invalid'; key: string; alias: string; reason: string }
  | { kind: 'unmapped' }

export function normalizePosixPath(input: string): string {
  const replaced = input.trim().replace(/\\/g, '/')
  if (!replaced) {
    return ''
  }
  const hasLeadingDouble = replaced.startsWith('//')
  const collapsed = replaced.replace(/\/{2,}/g, '/')
  return hasLeadingDouble ? `/${collapsed}` : collapsed
}

export function classifyWorkspaceRole(
  workspaceKind: 'worktree' | 'folder',
  workspacePath: string
): WorkspaceRole {
  const normalized = normalizePosixPath(workspacePath)
  if (workspaceKind === 'folder') {
    if (normalized.includes(GROUP_PATH_MARKER)) {
      return 'group'
    }
    if (normalized.includes(BOT_PATH_MARKER)) {
      return 'bot'
    }
    return 'folder'
  }
  return 'repo'
}

export function parseEditableRootDirs(raw: string | undefined | null): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return []
  }
  const roots: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    roots.push(trimmed)
  }
  return roots
}

export function normalizeMaxSessions(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(50, Math.round(raw)))
  }
  return DEFAULT_MAX_SESSIONS_TO_SCAN
}

export function validateSshAlias(alias: string): boolean {
  if (typeof alias !== 'string') {
    return false
  }
  if (alias.length === 0 || alias.length > 128) {
    return false
  }
  if (alias.startsWith('-')) {
    return false
  }
  return SSH_ALIAS_RE.test(alias)
}

export function validateSshHostKey(hostKey: string): boolean {
  if (typeof hostKey !== 'string') {
    return false
  }
  const trimmed = hostKey.trim()
  if (trimmed.length === 0 || trimmed.length > 200) {
    return false
  }
  if (trimmed.includes('=') || HOST_KEY_CTRL_RE.test(trimmed)) {
    return false
  }
  return true
}

export function serializeRemoteHostSshMap(entries: readonly RemoteHostSshEntry[]): string {
  return entries.map((e) => `${e.key}=${e.alias}`).join('\n')
}

export function upsertRemoteSshMapping(
  rawMap: string | undefined | null,
  hostKey: string,
  alias: string
): string {
  const cleanKey = hostKey.trim()
  const cleanAlias = alias.trim()
  if (!validateSshHostKey(cleanKey)) {
    throw new Error('Invalid host key.')
  }
  if (!validateSshAlias(cleanAlias)) {
    throw new Error(
      `Invalid SSH alias "${cleanAlias}". Aliases must match ^[A-Za-z0-9._@:-]+$ and must not start with "-".`
    )
  }
  const existing = parseRemoteHostSshMap(rawMap)
  const keyLower = cleanKey.toLowerCase()
  let replaced = false
  const next: RemoteHostSshEntry[] = existing.map((entry) => {
    if (entry.key === cleanKey || entry.key.toLowerCase() === keyLower) {
      replaced = true
      return { key: cleanKey, alias: cleanAlias }
    }
    return entry
  })
  if (!replaced) {
    next.push({ key: cleanKey, alias: cleanAlias })
  }
  return serializeRemoteHostSshMap(next)
}

export function removeRemoteSshMapping(
  rawMap: string | undefined | null,
  hostKey: string
): string {
  const cleanKey = hostKey.trim()
  if (!cleanKey) {
    return serializeRemoteHostSshMap(parseRemoteHostSshMap(rawMap))
  }
  const keyLower = cleanKey.toLowerCase()
  const remaining = parseRemoteHostSshMap(rawMap).filter(
    (entry) => entry.key !== cleanKey && entry.key.toLowerCase() !== keyLower
  )
  return serializeRemoteHostSshMap(remaining)
}

export function parseRemoteHostSshMap(raw: string | undefined | null): RemoteHostSshEntry[] {
  if (typeof raw !== 'string') {
    return []
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return []
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries: RemoteHostSshEntry[] = []
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const key = k.trim()
          const alias = typeof v === 'string' ? v.trim() : ''
          if (key && alias) {
            entries.push({ key, alias })
          }
        }
        return entries
      }
    } catch {
      // Fall through to line-based parsing if JSON is invalid.
    }
  }

  const entries: RemoteHostSshEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean || clean.startsWith('#')) {
      continue
    }
    const eqIndex = clean.indexOf('=')
    if (eqIndex <= 0) {
      continue
    }
    const key = clean.slice(0, eqIndex).trim()
    const alias = clean.slice(eqIndex + 1).trim()
    if (key && alias) {
      entries.push({ key, alias })
    }
  }
  return entries
}

export function resolveRemoteSshAlias(
  rawMap: string | undefined | null,
  target: {
    hostId?: string | null
    runtimeHostId?: string | null
    environmentName?: string | null
    workspaceName?: string | null
    project?: string | null
  }
): ResolvedSshMapping {
  const entries = parseRemoteHostSshMap(rawMap)
  if (entries.length === 0) {
    return { kind: 'unmapped' }
  }

  const finalize = (entry: RemoteHostSshEntry): ResolvedSshMapping => {
    if (!validateSshAlias(entry.alias)) {
      return {
        kind: 'invalid',
        key: entry.key,
        alias: entry.alias,
        reason: `Invalid SSH alias "${entry.alias}". Aliases must match ^[A-Za-z0-9._@:-]+$ and must not start with "-".`
      }
    }
    return { kind: 'mapped', key: entry.key, alias: entry.alias }
  }

  const hostIds = [target.hostId?.trim() || '', target.runtimeHostId?.trim() || ''].filter(Boolean)
  const envName = target.environmentName?.trim() || ''
  const project = target.project?.trim() || ''
  const workspaceName = target.workspaceName?.trim() || ''

  // 1. Exact hostId / runtimeHostId match (case-sensitive, then case-insensitive)
  for (const hostId of hostIds) {
    const exact = entries.find((e) => e.key === hostId)
    if (exact) {
      return finalize(exact)
    }
    const hostIdLower = hostId.toLowerCase()
    const exactCi = entries.find((e) => e.key.toLowerCase() === hostIdLower)
    if (exactCi) {
      return finalize(exactCi)
    }
  }

  // 2. Exact environment name match (e.g. "mac-mini=mac-mini")
  if (envName) {
    const envLower = envName.toLowerCase()
    const envMatch = entries.find((e) => e.key !== '*' && e.key.toLowerCase() === envLower)
    if (envMatch) {
      return finalize(envMatch)
    }
  }

  // 3. Exact project / workspaceName match
  const names = [project, workspaceName].filter(Boolean)
  for (const name of names) {
    const nameLower = name.toLowerCase()
    const match = entries.find((e) => e.key !== '*' && e.key.toLowerCase() === nameLower)
    if (match) {
      return finalize(match)
    }
  }

  // 4. Longest prefix match on hostId / runtimeHostId (e.g. "runtime:" or "ssh:mac-")
  if (hostIds.length > 0) {
    let bestPrefix: RemoteHostSshEntry | null = null
    for (const hostId of hostIds) {
      const hostIdLower = hostId.toLowerCase()
      for (const entry of entries) {
        if (entry.key === '*') {
          continue
        }
        if (hostIdLower.startsWith(entry.key.toLowerCase())) {
          if (!bestPrefix || entry.key.length > bestPrefix.key.length) {
            bestPrefix = entry
          }
        }
      }
    }
    if (bestPrefix) {
      return finalize(bestPrefix)
    }
  }

  // 5. Wildcard fallback "*"
  const wildcard = entries.find((e) => e.key === '*')
  if (wildcard) {
    return finalize(wildcard)
  }

  return { kind: 'unmapped' }
}

export function normalizeGroupMode(raw: unknown): FileGroupMode {
  if (raw === 'time' || raw === 'topic' || raw === 'session') {
    return raw
  }
  return DEFAULT_GROUP_MODE
}
