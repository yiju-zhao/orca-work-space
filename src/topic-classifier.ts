import type { FileGroupMode, MentionedFileEntry, SessionSummary, WorkspaceRole } from './protocol'

export type TopicKind =
  | 'note'
  | 'session'
  | 'project'
  | 'artifacts'
  | 'downloads'
  | 'protected'
  | 'folder'

export type TopicDescriptor = {
  key: string
  label: string
  kind: TopicKind
  priority: number
}

export type TopicContext = {
  workspaceRole: WorkspaceRole
  workspacePath: string
  sessions?: readonly SessionSummary[]
}

export type MentionGroup = {
  key: string
  label: string
  kind: TopicKind | 'time'
  priority: number
  latestMentionedAt: string | null
  files: MentionedFileEntry[]
}

const GENERIC_SESSION_TITLES = new Set([
  'home',
  '对话',
  'new chat',
  'untitled',
  'tidy-up',
  'getting set up'
])

const PROJECT_PATH_RE = /(?:^|\/)(?:repos|workspaces|worktrees|Projects|projects)\/([^/]+)\//
const STATE_PATH_RE = /(?:^|\/)Developer\/state\/([^/]+)\//
const ARTIFACTS_PATH_RE =
  /(?:^|\/)(?:chat-scratch|agy-sessions|agent-session-attachments|brain)\//
const DOWNLOADS_PATH_RE = /(?:^|\/)(?:Downloads|Desktop)\//

function isGenericSessionTitle(title: string | undefined | null): boolean {
  if (typeof title !== 'string') {
    return true
  }
  const clean = title.trim().toLowerCase()
  if (!clean) {
    return true
  }
  if (GENERIC_SESSION_TITLES.has(clean)) {
    return true
  }
  if (clean.startsWith('first run setup') || clean.startsWith('first-run bot setup')) {
    return true
  }
  return false
}

function compareIsoDesc(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (!a) return 1
  if (!b) return -1
  return b.localeCompare(a)
}

function extractParentDirName(normPath: string): string {
  const clean = normPath.replace(/\/+$/, '')
  const lastSlash = clean.lastIndexOf('/')
  if (lastSlash <= 0) {
    return '/'
  }
  const dir = clean.slice(0, lastSlash)
  const parentSlash = dir.lastIndexOf('/')
  const name = parentSlash >= 0 ? dir.slice(parentSlash + 1) : dir
  return name || '/'
}

export function classifyMentionTopic(
  file: MentionedFileEntry,
  _context: TopicContext
): TopicDescriptor {
  // 1. Protected credential files
  if (file.protected) {
    return {
      key: 'protected',
      label: '受保护系统文件',
      kind: 'protected',
      priority: 90
    }
  }

  // 2. Pinned workspace notes
  if (file.pinnedNote) {
    return {
      key: 'pinned-notes',
      label: '工作区笔记',
      kind: 'note',
      priority: 0
    }
  }

  // 3. Meaningful named session title on the most recent mention
  const latestSessionTitle = file.mentions[0]?.sessionTitle?.trim() || ''
  if (latestSessionTitle && !isGenericSessionTitle(latestSessionTitle)) {
    const normalizedTitle = latestSessionTitle.toLowerCase().replace(/\s+/g, ' ')
    return {
      key: `session:${normalizedTitle}`,
      label: latestSessionTitle,
      kind: 'session',
      priority: 10
    }
  }

  // 4. URL-based classification for generic / Home chats
  if (file.entryKind === 'url' || file.category === 'url') {
    try {
      const parsed = new URL(file.path)
      const host = parsed.hostname.replace(/^www\./i, '').toLowerCase()
      const segs = parsed.pathname.split('/').filter(Boolean)
      if (host === 'github.com' && segs.length >= 2) {
        const repo = `${segs[0]}/${segs[1]}`
        return {
          key: `url-repo:${repo.toLowerCase()}`,
          label: `网页 · ${repo}`,
          kind: 'project',
          priority: 22
        }
      }
      if (host) {
        return {
          key: `url-host:${host}`,
          label: `网页 · ${host}`,
          kind: 'folder',
          priority: 45
        }
      }
    } catch {
      // Fall through to generic web label.
    }
    return {
      key: 'url-web',
      label: '网页链接',
      kind: 'folder',
      priority: 45
    }
  }

  // 5. Path-based classification for generic / Home chats
  const normPath = (file.path || file.displayPath || '').replace(/\\/g, '/')

  if (normPath.includes('/.orca/bots/group-')) {
    return {
      key: 'bot-group-dir',
      label: '群工作区文件',
      kind: 'project',
      priority: 15
    }
  }
  if (normPath.includes('/.orca/bots/')) {
    return {
      key: 'bot-home-dir',
      label: 'Bot 设定与记忆',
      kind: 'project',
      priority: 15
    }
  }

  const projectMatch = PROJECT_PATH_RE.exec(normPath)
  if (projectMatch && projectMatch[1]) {
    const name = projectMatch[1]
    return {
      key: `project:${name}`,
      label: `项目 · ${name}`,
      kind: 'project',
      priority: 20
    }
  }

  const stateMatch = STATE_PATH_RE.exec(normPath)
  if (stateMatch && stateMatch[1]) {
    const name = stateMatch[1]
    return {
      key: `state:${name}`,
      label: `专题 · ${name}`,
      kind: 'project',
      priority: 25
    }
  }

  if (ARTIFACTS_PATH_RE.test(normPath)) {
    return {
      key: 'artifacts',
      label: '任务报告与附件',
      kind: 'artifacts',
      priority: 30
    }
  }

  if (DOWNLOADS_PATH_RE.test(normPath)) {
    return {
      key: 'downloads',
      label: '下载与桌面文件',
      kind: 'downloads',
      priority: 40
    }
  }

  const parent = extractParentDirName(normPath)
  return {
    key: `dir:${parent}`,
    label: `目录 · ${parent}`,
    kind: 'folder',
    priority: 50
  }
}

export function groupMentions(
  files: readonly MentionedFileEntry[],
  mode: FileGroupMode,
  context: TopicContext
): MentionGroup[] {
  if (files.length === 0) {
    return []
  }

  if (mode === 'time') {
    let latest: string | null = null
    for (const f of files) {
      if (f.lastMentionedAt && (!latest || f.lastMentionedAt > latest)) {
        latest = f.lastMentionedAt
      }
    }
    return [
      {
        key: 'all',
        label: '按时间',
        kind: 'time',
        priority: 0,
        latestMentionedAt: latest,
        files: [...files]
      }
    ]
  }

  if (mode === 'session') {
    const sessionSpeakerMap = new Map<string, string>()
    if (context.sessions) {
      for (const s of context.sessions) {
        if (s.speaker) {
          sessionSpeakerMap.set(s.sessionId, s.speaker)
        }
      }
    }

    const groups = new Map<string, MentionGroup>()
    for (const file of files) {
      const latest = file.mentions[0]
      let key: string
      let label: string
      let kind: TopicKind = 'session'
      let priority = 10

      if (!latest) {
        if (file.pinnedNote) {
          key = 'pinned-notes'
          label = '工作区笔记'
          kind = 'note'
          priority = 0
        } else {
          key = 'session:workspace'
          label = '工作区文件'
          kind = 'folder'
          priority = 50
        }
      } else {
        const title = latest.sessionTitle?.trim() || '对话'
        const botSpeaker =
          sessionSpeakerMap.get(latest.sessionId) ||
          (context.workspaceRole === 'group' && latest.speaker && latest.speaker !== 'User'
            ? latest.speaker
            : null)
        label = botSpeaker && !title.includes(botSpeaker) ? `${botSpeaker} · ${title}` : title
        key = `session:${latest.sessionId || label}`
      }

      let group = groups.get(key)
      if (!group) {
        group = {
          key,
          label,
          kind,
          priority,
          latestMentionedAt: null,
          files: []
        }
        groups.set(key, group)
      }
      group.files.push(file)
      if (
        file.lastMentionedAt &&
        (!group.latestMentionedAt || file.lastMentionedAt > group.latestMentionedAt)
      ) {
        group.latestMentionedAt = file.lastMentionedAt
      }
    }

    return Array.from(groups.values()).sort((a, b) => {
      if (a.kind === 'note' && b.kind !== 'note') return -1
      if (b.kind === 'note' && a.kind !== 'note') return 1
      const timeCmp = compareIsoDesc(a.latestMentionedAt, b.latestMentionedAt)
      if (timeCmp !== 0) return timeCmp
      if (a.files.length !== b.files.length) return b.files.length - a.files.length
      return a.label.localeCompare(b.label)
    })
  }

  // mode === 'topic'
  const groups = new Map<string, MentionGroup>()
  for (const file of files) {
    const desc = classifyMentionTopic(file, context)
    let group = groups.get(desc.key)
    if (!group) {
      group = {
        key: desc.key,
        label: desc.label,
        kind: desc.kind,
        priority: desc.priority,
        latestMentionedAt: null,
        files: []
      }
      groups.set(desc.key, group)
    }
    group.files.push(file)
    if (
      file.lastMentionedAt &&
      (!group.latestMentionedAt || file.lastMentionedAt > group.latestMentionedAt)
    ) {
      group.latestMentionedAt = file.lastMentionedAt
    }
  }

  const tierOf = (g: MentionGroup): number => {
    if (g.kind === 'note' || g.priority <= 0) return 0
    if (g.kind === 'protected' || g.priority >= 90) return 2
    return 1
  }

  return Array.from(groups.values()).sort((a, b) => {
    const ta = tierOf(a)
    const tb = tierOf(b)
    if (ta !== tb) return ta - tb
    const timeCmp = compareIsoDesc(a.latestMentionedAt, b.latestMentionedAt)
    if (timeCmp !== 0) return timeCmp
    if (a.files.length !== b.files.length) return b.files.length - a.files.length
    if (a.priority !== b.priority) return a.priority - b.priority
    return a.label.localeCompare(b.label)
  })
}
