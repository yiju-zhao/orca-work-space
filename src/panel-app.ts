import { getFileIconInfo, icon } from './icons.ts'
import type {
  FileGroupMode,
  MentionedFileEntry,
  QuickSettingsSnapshot,
  SessionSummary,
  WorkspaceRole,
  WorkspaceStatus
} from './protocol.ts'
import {
  buildSessionToneMap,
  formatSessionTagLabel,
  getSessionToneIndex
} from './session-tag-colors.ts'
import { groupMentions } from './topic-classifier.ts'

type CategoryFilter = 'all' | 'docs' | 'images' | 'html' | 'code' | 'url'

const appEl = document.getElementById('app') as HTMLElement
const popoverEl = document.getElementById('file-popover') as HTMLElement
const toastEl = document.getElementById('toast') as HTMLElement

let workspaceStatus: WorkspaceStatus | null = null
let mentionedFiles: MentionedFileEntry[] = []
let sessions: SessionSummary[] = []
let scannedSessions = 0
let listTruncated = false
let hiddenMissingCount = 0
let listLoading = false
let listError: string | null = null

let searchQuery = ''
let categoryFilter: CategoryFilter = 'all'
let sessionFilter = 'all'
let groupMode: FileGroupMode = 'time'
const collapsedGroups = new Set<string>()
let selectedEntryPath: string | null = null
let popoverEntryPath: string | null = null

let showCreateBar = false
let createPathInput = ''
let createError: string | null = null

// One-click SSH bind state
let bindAliasInput = ''
let bindWorkspaceKey = ''
let bindUserEdited = false
let bindBusy = false
let autoDetectBusy = false
let autoDetectMatches: string[] = []
let bindError: { stage: 'validation' | 'ssh-test' | 'auto-detect'; message: string; hostKey: string; alias: string } | null = null

// In-panel Quick Settings state
let showQuickSettings = false
let quickSettingsLoading = false
let quickSettingsSaving = false
let quickSettings: QuickSettingsSnapshot | null = null
let qsAddHostKey = ''
let qsAddAlias = ''
let qsBindBusy = false
let qsBindError: { stage: 'validation' | 'ssh-test'; message: string; hostKey: string; alias: string } | null = null
let qsMaxSessionsDraft = '15'

let loadWorkspaceSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function showToast(message: string): void {
  toastEl.textContent = message
  toastEl.classList.add('is-visible')
  if (toastTimer) {
    clearTimeout(toastTimer)
  }
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('is-visible')
  }, 2400)
}

function formatRelativeTime(iso: string | null): string {
  if (!iso) {
    return ''
  }
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) {
    return ''
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) {
    return '刚刚'
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${diffMin}分钟前`
  }
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) {
    return `${diffHr}小时前`
  }
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 14) {
    return `${diffDay}天前`
  }
  const d = new Date(ts)
  return `${d.getMonth() + 1}-${d.getDate()}`
}

function roleBadgeLabel(role: WorkspaceRole): string {
  switch (role) {
    case 'group':
      return 'Group'
    case 'bot':
      return 'Bot'
    case 'repo':
      return 'Repo'
    default:
      return 'Folder'
  }
}

function compactFolderLabel(entry: MentionedFileEntry): string {
  const dp = entry.displayPath
  if (!dp || dp === entry.name) {
    return '当前工作区'
  }
  const suffix = `/${entry.name}`
  if (dp.endsWith(suffix)) {
    const dir = dp.slice(0, -suffix.length)
    return dir || '当前工作区'
  }
  return dp
}

function hasRootNotesMd(): boolean {
  return mentionedFiles.some(
    (f) => f.inWorkspace && f.relPathInWorkspace?.toLowerCase() === 'notes.md' && f.exists
  )
}

function isUrlEntry(entry: Pick<MentionedFileEntry, 'entryKind' | 'category'>): boolean {
  return entry.entryKind === 'url' || entry.category === 'url'
}

function matchesCategoryFilter(entry: MentionedFileEntry, filter: CategoryFilter): boolean {
  if (filter === 'all') {
    return true
  }
  if (filter === 'url') {
    return isUrlEntry(entry)
  }
  if (isUrlEntry(entry)) {
    return false
  }
  if (filter === 'docs') {
    return entry.category === 'markdown' || entry.category === 'text'
  }
  if (filter === 'images') {
    return entry.category === 'image'
  }
  if (filter === 'html') {
    return entry.category === 'html'
  }
  return entry.category === 'json' || entry.category === 'code' || entry.category === 'other'
}

function getSessionAndSearchFilteredFiles(): MentionedFileEntry[] {
  const q = searchQuery.trim().toLowerCase()
  return mentionedFiles.filter((entry) => {
    if (sessionFilter !== 'all') {
      const inSession = entry.mentions.some((m) => m.sessionId === sessionFilter)
      if (!inSession) {
        return false
      }
    }
    if (q) {
      const hay = [
        entry.name,
        entry.displayPath,
        entry.path,
        ...entry.mentions.map((m) => `${m.speaker} ${m.sessionTitle} ${m.snippet}`)
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(q)) {
        return false
      }
    }
    return true
  })
}

function getFilteredFiles(baseFiles: MentionedFileEntry[] = getSessionAndSearchFilteredFiles()): MentionedFileEntry[] {
  if (categoryFilter === 'all') {
    return baseFiles
  }
  return baseFiles.filter((entry) => matchesCategoryFilter(entry, categoryFilter))
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false
  }
  try {
    const res = await orca.plugin.request('workspace.copyText', { text })
    if (res?.ok) {
      return true
    }
  } catch {
    // Fall through to browser clipboard fallbacks.
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy execCommand fallback.
  }

  let ta: HTMLTextAreaElement | null = null
  try {
    ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    if (ta && ta.parentNode) {
      ta.parentNode.removeChild(ta)
    }
  }
}

function flashCopyButtonIcon(btn: HTMLButtonElement, size: number): void {
  btn.innerHTML = icon('check', { size })
  btn.classList.add('is-copied')
  setTimeout(() => {
    if (btn.isConnected) {
      btn.innerHTML = icon('copy', { size })
      btn.classList.remove('is-copied')
    }
  }, 1200)
}

function closeFilePopover(): void {
  if (!popoverEntryPath && popoverEl.hidden) {
    return
  }
  popoverEntryPath = null
  popoverEl.hidden = true
  popoverEl.innerHTML = ''
}

function openFilePopover(entry: MentionedFileEntry, anchorEl: HTMLElement): void {
  if (popoverEntryPath === entry.path && !popoverEl.hidden) {
    closeFilePopover()
    return
  }

  popoverEntryPath = entry.path
  markSelectedRow(entry.path)

  if (isUrlEntry(entry)) {
    popoverEl.innerHTML = `
      <div class="fap-header">
        <div class="fap-path" title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</div>
        <div class="fap-header-actions">
          <button type="button" class="icon-btn icon-btn-sm" data-fap-copy="${escapeHtml(entry.path)}" data-fap-copy-label="链接" title="复制链接" aria-label="复制链接">${icon('copy', { size: 13.5 })}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-fap-settings="true" title="快捷设置" aria-label="快捷设置">${icon('settings', { size: 13.5 })}</button>
        </div>
      </div>
      <div class="fap-divider"></div>
      <div class="fap-menu">
        <button type="button" class="fap-item" role="menuitem" data-fap-action="open-url">
          <span class="fap-item-label">${icon('externalLink', { size: 14 })}<span>Open in browser</span></span>
          <span class="fap-kbd-group"><kbd>⌘</kbd><kbd>Click</kbd></span>
        </button>
        <button type="button" class="fap-item" role="menuitem" data-fap-action="copy-url">
          <span class="fap-item-label">${icon('copy', { size: 14 })}<span>Copy URL</span></span>
        </button>
      </div>
    `
  } else {
    const externalDisabled = !entry.exists || entry.protected
    const openFileDisabled = externalDisabled || !entry.canOpenInOrcaEditor
    const outOfWorkspace = entry.exists && !entry.protected && !entry.canOpenInOrcaEditor
    const noticeHtml = entry.protected
      ? `<div class="fap-notice">敏感凭证文件已受保护，仅支持复制路径</div>`
      : !entry.exists
        ? `<div class="fap-notice">文件在当前主机不存在，仅支持复制路径</div>`
        : ''

    popoverEl.innerHTML = `
      <div class="fap-header">
        <div class="fap-path" title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</div>
        <div class="fap-header-actions">
          <button type="button" class="icon-btn icon-btn-sm" data-fap-copy="${escapeHtml(entry.path)}" title="复制路径" aria-label="复制路径">${icon('copy', { size: 13.5 })}</button>
          <button type="button" class="icon-btn icon-btn-sm" data-fap-settings="true" title="快捷设置" aria-label="快捷设置">${icon('settings', { size: 13.5 })}</button>
        </div>
      </div>
      <div class="fap-divider"></div>
      <div class="fap-menu">
        ${noticeHtml}
        <button type="button" class="fap-item" role="menuitem" data-fap-action="open-file" ${openFileDisabled ? 'disabled' : ''}${outOfWorkspace ? ' title="Orca 插件 API 仅支持在主编辑器打开已注册工作区内的文件，请使用下方 Open with default app 或 Reveal in Finder"' : ''}>
          <span class="fap-item-label">Open file</span>
          ${
            outOfWorkspace
              ? '<span class="fap-muted-hint">不在工作区内</span>'
              : '<span class="fap-kbd-group"><kbd>⌘</kbd><kbd>Click</kbd></span>'
          }
        </button>
        <button type="button" class="fap-item" role="menuitem" data-fap-action="open-default" ${externalDisabled ? 'disabled' : ''}>
          <span class="fap-item-label">Open with default app</span>
          <span class="fap-kbd-group"><kbd>⇧</kbd><kbd>⌘</kbd><kbd>Click</kbd></span>
        </button>
        <button type="button" class="fap-item" role="menuitem" data-fap-action="reveal-finder" ${externalDisabled ? 'disabled' : ''}>
          <span class="fap-item-label">${icon('externalLink', { size: 14 })}<span>Reveal in Finder</span></span>
        </button>
      </div>
    `
  }

  popoverEl.hidden = false
  popoverEl.style.left = '8px'
  popoverEl.style.top = '8px'

  const anchorRect = anchorEl.getBoundingClientRect()
  const popRect = popoverEl.getBoundingClientRect()
  const margin = 8
  const gap = 4

  let left = anchorRect.left + 8
  if (left + popRect.width > window.innerWidth - margin) {
    left = window.innerWidth - popRect.width - margin
  }
  if (left < margin) {
    left = margin
  }

  let top = anchorRect.bottom + gap
  if (top + popRect.height > window.innerHeight - margin) {
    const flipped = anchorRect.top - popRect.height - gap
    if (flipped >= margin) {
      top = flipped
    } else {
      top = Math.max(margin, window.innerHeight - popRect.height - margin)
    }
  }

  popoverEl.style.left = `${Math.round(left)}px`
  popoverEl.style.top = `${Math.round(top)}px`
}

async function refreshMentions(options: { forceRefresh?: boolean; silent?: boolean } = {}): Promise<void> {
  if (!workspaceStatus || workspaceStatus.status !== 'active') {
    return
  }
  const workspaceId = workspaceStatus.workspaceId
  const seq = ++loadWorkspaceSeq

  if (!options.silent) {
    listLoading = true
    listError = null
    render()
  }

  try {
    const res = await orca.plugin.request('workspace.listMentions', {
      workspaceId,
      refresh: Boolean(options.forceRefresh)
    })
    if (seq !== loadWorkspaceSeq) {
      return
    }
    if (!workspaceStatus || workspaceStatus.status !== 'active' || workspaceStatus.workspaceId !== workspaceId) {
      return
    }

    mentionedFiles = res.files
    sessions = res.sessions
    scannedSessions = res.scannedSessions
    listTruncated = res.truncated
    hiddenMissingCount =
      typeof res.hiddenMissingCount === 'number' && Number.isFinite(res.hiddenMissingCount) && res.hiddenMissingCount > 0
        ? res.hiddenMissingCount
        : 0
    listLoading = false
    listError = null

    if (sessionFilter !== 'all' && !sessions.some((s) => s.sessionId === sessionFilter)) {
      sessionFilter = 'all'
    }
    if (selectedEntryPath && !mentionedFiles.some((f) => f.path === selectedEntryPath)) {
      selectedEntryPath = null
    }

    render()
  } catch (err) {
    if (seq !== loadWorkspaceSeq) {
      return
    }
    listLoading = false
    listError = err instanceof Error ? err.message : String(err)
    render()
  }
}

function applyWorkspaceStatus(next: WorkspaceStatus, options: { forceReload?: boolean } = {}): void {
  const prev = workspaceStatus
  const prevActiveId = prev && prev.status === 'active' ? prev.workspaceId : null
  const nextActiveId = next.status === 'active' ? next.workspaceId : null
  const switched = prevActiveId !== nextActiveId || prev?.status !== next.status

  workspaceStatus = next
  groupMode = next.defaultGroupMode

  if (next.status !== 'active') {
    closeFilePopover()
    mentionedFiles = []
    sessions = []
    scannedSessions = 0
    listTruncated = false
    hiddenMissingCount = 0
    selectedEntryPath = null
    listError = null
    showCreateBar = false
    createError = null
    if (next.status === 'unmapped-remote') {
      const nextBindKey = `${next.workspaceId}::${next.recommendedHostKey}`
      const defaultAlias = next.recommendedSshAlias || ''
      if (bindWorkspaceKey !== nextBindKey) {
        bindWorkspaceKey = nextBindKey
        bindAliasInput = defaultAlias
        bindUserEdited = false
        bindError = null
        autoDetectMatches = []
      } else if (!bindUserEdited) {
        bindAliasInput = defaultAlias
      }
      if (!qsAddHostKey) {
        qsAddHostKey = next.recommendedHostKey
      }
      if (!qsAddAlias && defaultAlias) {
        qsAddAlias = defaultAlias
      }
    } else {
      bindWorkspaceKey = ''
      bindUserEdited = false
      bindError = null
      autoDetectMatches = []
    }
    render()
    return
  }

  bindWorkspaceKey = ''
  bindUserEdited = false
  bindBusy = false
  autoDetectBusy = false
  autoDetectMatches = []
  bindError = null

  if (switched) {
    closeFilePopover()
    mentionedFiles = []
    sessions = []
    scannedSessions = 0
    hiddenMissingCount = 0
    selectedEntryPath = null
    searchQuery = ''
    categoryFilter = 'all'
    sessionFilter = 'all'
    collapsedGroups.clear()
    listError = null
    showCreateBar = false
    createError = null
    render()
    void refreshMentions({ forceRefresh: true })
  } else if (options.forceReload) {
    render()
    void refreshMentions({ forceRefresh: true })
  } else {
    render()
  }
}

async function loadWorkspaceState(refresh = false): Promise<void> {
  try {
    const state = await orca.plugin.request('workspace.getState', { refresh })
    applyWorkspaceStatus(state, { forceReload: refresh })
  } catch (err) {
    listError = err instanceof Error ? err.message : String(err)
    render()
  }
}

function markSelectedRow(filePath: string): void {
  selectedEntryPath = filePath
  const rows = appEl.querySelectorAll<HTMLElement>('.mention-row')
  for (const row of rows) {
    row.classList.toggle('is-selected', row.dataset.openRowPath === filePath)
  }
}

async function openPathInEditor(
  filePath: string,
  fileName?: string,
  options: { lineStart?: number; fallbackToExternal?: boolean } = {}
): Promise<void> {
  if (!workspaceStatus || workspaceStatus.status !== 'active') {
    return
  }
  const label = fileName || filePath.split('/').pop() || filePath
  try {
    const req: {
      workspaceId: string
      filePath: string
      lineStart?: number
      fallbackToExternal?: boolean
    } = {
      workspaceId: workspaceStatus.workspaceId,
      filePath,
      fallbackToExternal: Boolean(options.fallbackToExternal)
    }
    if (
      typeof options.lineStart === 'number' &&
      Number.isInteger(options.lineStart) &&
      options.lineStart > 0
    ) {
      req.lineStart = options.lineStart
    }

    const res = await orca.plugin.request('workspace.openInEditor', req)
    if (res.opened) {
      if (res.mode === 'orca-editor') {
        const sameWorkspace =
          !res.workspaceName || res.workspaceName === workspaceStatus.workspaceName
        showToast(
          sameWorkspace
            ? `已在 Orca 打开 ${label}`
            : `已在 Orca 打开 ${label}（${res.workspaceName}）`
        )
        return
      }
      if (res.mode === 'revealed-in-finder') {
        showToast(`安全保护：已在 Finder 中定位 ${label}`)
        return
      }
      if (res.mode === 'remote-temp-external') {
        showToast(`不在 Orca 工作区内，已拉取只读副本并在外部打开 ${label}`)
        return
      }
      showToast(`不在 Orca 工作区内，已在外部应用打开 ${label}`)
      return
    }
    if (res.reason?.includes('不在') && res.reason?.includes('工作区内')) {
      showToast('该文件不在已注册 Orca 工作区内，请使用「Open with default app」(⇧⌘Click)')
      return
    }
    showToast(res.reason || `无法在 Orca 打开 ${label}`)
  } catch (err) {
    showToast(`打开失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function openPathExternally(
  filePath: string,
  fileName?: string,
  options: { revealOnly?: boolean } = {}
): Promise<void> {
  if (!workspaceStatus || workspaceStatus.status !== 'active') {
    return
  }
  const label = fileName || filePath.split('/').pop() || filePath
  try {
    const res = await orca.plugin.request('workspace.openExternally', {
      workspaceId: workspaceStatus.workspaceId,
      filePath,
      revealOnly: Boolean(options.revealOnly)
    })
    if (res.opened) {
      if (res.mode === 'revealed-in-finder') {
        showToast(
          res.reason === 'executable-guard'
            ? `安全保护：已在 Finder 中定位 ${label}`
            : `已在 Finder 中定位 ${label}`
        )
      } else if (res.mode === 'remote-temp-revealed') {
        showToast(`已拉取只读副本并在 Finder 中定位 ${label}`)
      } else if (res.mode === 'remote-temp-external') {
        showToast(`已拉取只读副本并在外部打开 ${label}`)
      } else {
        showToast(`已在外部应用打开 ${label}`)
      }
      return
    }
    const copied = await copyTextToClipboard(filePath)
    showToast(
      copied
        ? `${res.reason || `无法外部打开 ${label}`}（已复制路径）`
        : res.reason || `无法外部打开 ${label}`
    )
  } catch (err) {
    showToast(`外部打开失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function openUrlInBrowser(url: string, displayName?: string): Promise<void> {
  const label = displayName || url
  try {
    const res = await orca.plugin.request('workspace.openUrl', { url })
    if (res.ok) {
      showToast(`已在浏览器打开 ${label}`)
      return
    }
    showToast(`打开链接失败：${res.error}`)
  } catch (err) {
    showToast(`打开链接失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runDirectOpenAction(
  entry: MentionedFileEntry,
  action: 'open-file' | 'open-default' | 'reveal-finder' | 'open-url' | 'copy-url'
): Promise<void> {
  if (isUrlEntry(entry) || action === 'open-url' || action === 'copy-url') {
    markSelectedRow(entry.path)
    if (action === 'copy-url') {
      const copied = await copyTextToClipboard(entry.path)
      showToast(copied ? '已复制链接' : '复制失败')
      return
    }
    await openUrlInBrowser(entry.path, entry.name)
    return
  }
  if (entry.protected) {
    const copied = await copyTextToClipboard(entry.path)
    showToast(copied ? '敏感凭证文件已受保护，已复制路径' : '敏感凭证文件已受保护（复制失败）')
    return
  }
  if (!entry.exists) {
    const copied = await copyTextToClipboard(entry.path)
    showToast(copied ? '文件在当前主机不存在，已复制路径' : '文件在当前主机不存在（复制失败）')
    return
  }
  markSelectedRow(entry.path)
  if (action === 'open-file') {
    await openPathInEditor(entry.path, entry.name, {
      lineStart: entry.lineStart,
      fallbackToExternal: false
    })
    return
  }
  if (action === 'open-default') {
    await openPathExternally(entry.path, entry.name, { revealOnly: false })
    return
  }
  await openPathExternally(entry.path, entry.name, { revealOnly: true })
}

async function createMarkdownNote(rawPath: string): Promise<void> {
  if (!workspaceStatus || workspaceStatus.status !== 'active') {
    return
  }
  let targetPath = rawPath.trim()
  if (!targetPath) {
    createError = '请输入笔记文件名，例如 NOTES.md 或 notes/summary.md'
    render()
    return
  }
  if (!targetPath.toLowerCase().endsWith('.md')) {
    targetPath = `${targetPath}.md`
  }

  const baseName = targetPath.split('/').pop()?.replace(/\.md$/i, '') || 'Notes'
  const initialContent =
    baseName.toLowerCase() === 'notes'
      ? `# ${workspaceStatus.workspaceName} Notes\n\n`
      : `# ${baseName}\n\n`

  createError = null
  render()

  try {
    const res = await orca.plugin.request('workspace.createNote', {
      workspaceId: workspaceStatus.workspaceId,
      relPath: targetPath,
      content: initialContent
    })
    if (!res.ok) {
      createError = res.message || '文件已存在'
      render()
      return
    }
    showCreateBar = false
    createPathInput = ''
    createError = null
    selectedEntryPath = res.filePath
    await refreshMentions({ silent: true })
    await openPathInEditor(res.filePath, res.relPath.split('/').pop() || res.relPath, {
      fallbackToExternal: false
    })
  } catch (err) {
    createError = err instanceof Error ? err.message : String(err)
    render()
  }
}

async function setGroupModeSetting(nextMode: FileGroupMode): Promise<void> {
  closeFilePopover()
  groupMode = nextMode
  render()
  try {
    const res = await orca.plugin.request('workspace.updateQuickSettings', {
      defaultGroupMode: nextMode
    })
    quickSettings = res.settings
    if (workspaceStatus) {
      workspaceStatus = { ...workspaceStatus, defaultGroupMode: nextMode }
    }
    render()
  } catch (err) {
    showToast(`保存分组设置失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function openQuickSettingsDrawer(): Promise<void> {
  closeFilePopover()
  showQuickSettings = true
  quickSettingsLoading = true
  qsBindError = null
  if (workspaceStatus?.status === 'unmapped-remote') {
    qsAddHostKey = workspaceStatus.recommendedHostKey
    qsAddAlias = workspaceStatus.recommendedSshAlias || qsAddAlias
  } else if (workspaceStatus?.status === 'active' && workspaceStatus.transport.kind === 'ssh') {
    qsAddHostKey = workspaceStatus.environmentName || workspaceStatus.hostId || qsAddHostKey
    qsAddAlias = workspaceStatus.transport.alias
  }
  render()
  try {
    const snap = await orca.plugin.request('workspace.getQuickSettings')
    quickSettings = snap
    qsMaxSessionsDraft = String(snap.maxSessionsToScan)
    if (!qsAddAlias && snap.detectedSshAliases.length > 0) {
      qsAddAlias = snap.detectedSshAliases[0]
    }
    quickSettingsLoading = false
    render()
  } catch (err) {
    quickSettingsLoading = false
    showToast(`加载设置失败：${err instanceof Error ? err.message : String(err)}`)
    render()
  }
}

async function performAutoDetectSsh(): Promise<void> {
  if (!workspaceStatus || workspaceStatus.status !== 'unmapped-remote' || autoDetectBusy || bindBusy) {
    return
  }
  autoDetectBusy = true
  autoDetectMatches = []
  bindError = null
  render()

  try {
    const res = await orca.plugin.request('workspace.autoDetectSshAlias', {
      workspaceId: workspaceStatus.workspaceId
    })
    autoDetectBusy = false
    if (res.ok) {
      showToast(`已自动识别并绑定 ${res.hostKey} → ${res.matchedAlias}`)
      applyWorkspaceStatus(res.state, { forceReload: true })
      return
    }
    if (res.stage === 'ambiguous') {
      autoDetectMatches = res.matches
    }
    bindError = {
      stage: 'auto-detect',
      message: res.error,
      hostKey: workspaceStatus.recommendedHostKey,
      alias: ''
    }
    render()
  } catch (err) {
    autoDetectBusy = false
    bindError = {
      stage: 'auto-detect',
      message: err instanceof Error ? err.message : String(err),
      hostKey: workspaceStatus.recommendedHostKey,
      alias: ''
    }
    render()
  }
}

async function performSshBind(
  hostKey: string,
  alias: string,
  options: { skipTest?: boolean; fromDrawer?: boolean } = {}
): Promise<void> {
  const cleanKey = hostKey.trim()
  const cleanAlias = alias.trim()
  if (options.fromDrawer) {
    qsBindBusy = true
    qsBindError = null
  } else {
    bindBusy = true
    bindError = null
  }
  render()

  try {
    const res = await orca.plugin.request('workspace.saveSshMapping', {
      hostKey: cleanKey,
      alias: cleanAlias,
      skipTest: Boolean(options.skipTest)
    })

    if (options.fromDrawer) {
      qsBindBusy = false
    } else {
      bindBusy = false
    }

    if (!res.ok) {
      const errObj = {
        stage: res.stage,
        message: res.error,
        hostKey: cleanKey,
        alias: cleanAlias
      }
      if (options.fromDrawer) {
        qsBindError = errObj
      } else {
        bindError = errObj
      }
      render()
      return
    }

    showToast(`已绑定 ${res.hostKey} → ${res.alias}`)
    if (options.fromDrawer) {
      qsAddHostKey = ''
      qsAddAlias = ''
      quickSettings = await orca.plugin.request('workspace.getQuickSettings')
    }
    applyWorkspaceStatus(res.state, { forceReload: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const errObj = { stage: 'ssh-test' as const, message: msg, hostKey: cleanKey, alias: cleanAlias }
    if (options.fromDrawer) {
      qsBindBusy = false
      qsBindError = errObj
    } else {
      bindBusy = false
      bindError = errObj
    }
    render()
  }
}

async function performRemoveSshMapping(hostKey: string): Promise<void> {
  try {
    const res = await orca.plugin.request('workspace.removeSshMapping', { hostKey })
    quickSettings = await orca.plugin.request('workspace.getQuickSettings')
    showToast(`已移除 ${hostKey}`)
    applyWorkspaceStatus(res.state)
  } catch (err) {
    showToast(`移除失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function setShowMissingFilesSetting(nextValue: boolean): Promise<void> {
  if (quickSettingsSaving) {
    return
  }
  quickSettingsSaving = true
  if (quickSettings) {
    quickSettings = { ...quickSettings, showMissingFiles: nextValue }
  }
  render()
  try {
    const res = await orca.plugin.request('workspace.updateQuickSettings', {
      showMissingFiles: nextValue
    })
    quickSettings = res.settings
    quickSettingsSaving = false
    showToast(nextValue ? '已开启显示不存在的文件' : '已自动隐藏不存在的文件')
    applyWorkspaceStatus(res.state, { forceReload: true })
  } catch (err) {
    quickSettingsSaving = false
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    render()
  }
}

async function saveQuickScanCount(): Promise<void> {
  const parsedMax = Number.parseInt(qsMaxSessionsDraft, 10)
  if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 50) {
    showToast('扫描对话数需为 1–50 之间的整数')
    return
  }
  quickSettingsSaving = true
  render()
  try {
    const res = await orca.plugin.request('workspace.updateQuickSettings', {
      maxSessionsToScan: parsedMax
    })
    quickSettings = res.settings
    qsMaxSessionsDraft = String(res.settings.maxSessionsToScan)
    quickSettingsSaving = false
    showToast('设置已保存')
    applyWorkspaceStatus(res.state, { forceReload: true })
  } catch (err) {
    quickSettingsSaving = false
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    render()
  }
}

function renderInactiveScreen(state: Extract<WorkspaceStatus, { status: 'inactive' }>): string {
  const isInvalidSsh = state.reason === 'invalid-ssh-alias'
  const title = isInvalidSsh ? '远程 SSH 别名配置无效' : '选择一个工作区查看对话文件'
  const desc = isInvalidSsh
    ? escapeHtml(state.detail || 'SSH 别名格式不合法，请检查插件设置中的 remoteHostSshMap。')
    : '聚焦任意 Orca 工作区（群、Bot、Git 仓库或文件夹）后，Work Space 会自动汇总该工作区对话中提到的文档、图片、HTML 与代码文件。'

  return `
    <div class="state-screen">
      <div class="state-card">
        <div class="state-icon${isInvalidSsh ? ' is-danger' : ''}">${icon(isInvalidSsh ? 'alertCircle' : 'folder', { size: 20 })}</div>
        <h2 class="state-title">${title}</h2>
        <p class="state-desc">${desc}</p>
        ${
          state.workspaceName
            ? `<div class="state-meta">
                <div class="state-meta-row"><span class="state-meta-label">当前工作区:</span><span>${escapeHtml(state.workspaceName)}</span></div>
                ${state.detail && !isInvalidSsh ? `<div class="state-meta-row"><span class="state-meta-label">说明:</span><span>${escapeHtml(state.detail)}</span></div>` : ''}
              </div>`
            : ''
        }
        <div class="state-actions">
          <button type="button" class="btn btn-xs" data-action="refresh-all">${icon('refreshCw', { size: 12 })}重新检测</button>
        </div>
      </div>
    </div>
  `
}

function renderQuickSettingsDrawer(): string {
  if (quickSettingsLoading && !quickSettings) {
    return `
      <div class="qs-drawer">
        <div class="qs-header">
          <span>快捷设置</span>
          <button type="button" class="icon-btn" data-action="close-quick-settings" title="关闭" aria-label="关闭快捷设置">${icon('x', { size: 14 })}</button>
        </div>
        <div class="state-screen"><div class="empty-state"><p class="state-desc">正在读取设置…</p></div></div>
      </div>
    `
  }

  const snap = quickSettings ?? {
    sshMappings: [],
    detectedSshAliases: [],
    defaultGroupMode: groupMode,
    maxSessionsToScan: 15
  }

  const mappingsHtml =
    snap.sshMappings.length > 0
      ? `
        <div class="qs-mapping-list">
          ${snap.sshMappings
            .map(
              (m) => `
                <div class="qs-mapping-row">
                  <span class="qs-mapping-pair">${escapeHtml(m.key)} → <strong>${escapeHtml(m.alias)}</strong></span>
                  <button type="button" class="icon-btn icon-btn-sm" data-remove-ssh-key="${escapeHtml(m.key)}" title="移除映射" aria-label="移除 ${escapeHtml(m.key)}">${icon('x', { size: 13 })}</button>
                </div>
              `
            )
            .join('')}
        </div>
      `
      : `<p class="qs-section-desc">暂无已配置的远程 SSH 映射。</p>`

  const aliasChipsHtml =
    snap.detectedSshAliases.length > 0
      ? `
        <div class="alias-chips">
          ${snap.detectedSshAliases
            .map(
              (a) =>
                `<button type="button" class="alias-chip${qsAddAlias === a ? ' is-active' : ''}" data-qs-pick-alias="${escapeHtml(a)}">${escapeHtml(a)}</button>`
            )
            .join('')}
        </div>
      `
      : ''

  const qsErrHtml = qsBindError
    ? `
      <div class="bind-error-box">
        <div class="bind-error-text">${escapeHtml(qsBindError.message)}</div>
        ${
          qsBindError.stage === 'ssh-test'
            ? `<div class="state-actions">
                <button type="button" class="btn btn-xs" data-action="qs-bind-skip-test" ${qsBindBusy ? 'disabled' : ''}>跳过检测直接保存</button>
              </div>`
            : ''
        }
      </div>
    `
    : ''

  return `
    <div class="qs-drawer">
      <div class="qs-header">
        <span>快捷设置</span>
        <button type="button" class="icon-btn" data-action="close-quick-settings" title="完成" aria-label="关闭快捷设置">${icon('x', { size: 14 })}</button>
      </div>
      <div class="qs-scroll">
        <section class="qs-section">
          <div class="qs-section-head">
            <h3 class="qs-section-title">远程 SSH 映射</h3>
            <p class="qs-section-desc">将远程环境名（如 mac-mini）或 Host ID 绑定到本机 ~/.ssh/config 别名。</p>
          </div>
          ${mappingsHtml}
          ${aliasChipsHtml}
          <form id="qs-ssh-form" class="bind-section">
            <div class="bind-row">
              <input id="qs-host-key" class="text-input" type="text" placeholder="Host Key (如 mac-mini)" value="${escapeHtml(qsAddHostKey)}" autocomplete="off" />
              <input id="qs-ssh-alias" class="text-input" type="text" placeholder="SSH 别名" value="${escapeHtml(qsAddAlias)}" autocomplete="off" />
              <button type="submit" class="btn btn-primary btn-xs" ${qsBindBusy ? 'disabled' : ''}>${qsBindBusy ? '测试中…' : '绑定'}</button>
            </div>
          </form>
          ${qsErrHtml}
        </section>

        <section class="qs-section">
          <div class="qs-row-inline">
            <div class="qs-section-head">
              <h3 class="qs-section-title">默认分组</h3>
              <p class="qs-section-desc">与列表顶部工具栏实时同步</p>
            </div>
            <div class="seg-control" role="tablist" aria-label="默认分组方式">
              <button type="button" class="${snap.defaultGroupMode === 'time' ? 'is-selected' : ''}" data-group-mode="time">时间</button>
              <button type="button" class="${snap.defaultGroupMode === 'topic' ? 'is-selected' : ''}" data-group-mode="topic">主题</button>
              <button type="button" class="${snap.defaultGroupMode === 'session' ? 'is-selected' : ''}" data-group-mode="session">对话</button>
            </div>
          </div>
        </section>

        <section class="qs-section">
          <div class="qs-row-inline qs-toggle-row">
            <div class="qs-section-head">
              <h3 class="qs-section-title">显示不存在的文件</h3>
              <p class="qs-section-desc">默认自动隐藏已删除或本机找不到的历史路径</p>
            </div>
            <button
              type="button"
              class="toggle-switch${snap.showMissingFiles ? ' is-checked' : ''}"
              role="switch"
              aria-checked="${snap.showMissingFiles ? 'true' : 'false'}"
              aria-label="显示不存在的文件"
              data-action="toggle-show-missing"
              ${quickSettingsSaving ? 'disabled' : ''}
            >
              <span class="toggle-switch-thumb"></span>
            </button>
          </div>
        </section>

        <section class="qs-section">
          <div class="qs-section-head">
            <h3 class="qs-section-title">扫描范围</h3>
          </div>
          <div class="qs-row-inline">
            <label class="qs-label" for="qs-max-sessions">扫描最近对话数 (1–50)</label>
            <div class="bind-row">
              <input id="qs-max-sessions" class="text-input qs-number" type="number" min="1" max="50" value="${escapeHtml(qsMaxSessionsDraft)}" />
              <button type="button" class="btn btn-primary btn-xs" data-action="save-qs-general" ${quickSettingsSaving ? 'disabled' : ''}>${quickSettingsSaving ? '保存中…' : '保存'}</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  `
}

function renderUnmappedRemoteScreen(state: Extract<WorkspaceStatus, { status: 'unmapped-remote' }>): string {
  const hostTitle = state.environmentName || state.hostId
  const roleLabel = roleBadgeLabel(state.workspaceRole)
  const anyBusy = bindBusy || autoDetectBusy

  const primaryBtnHtml = state.recommendedSshAlias
    ? `
      <button type="button" class="btn btn-primary btn-block" data-action="one-click-bind" ${anyBusy ? 'disabled' : ''}>
        ${bindBusy ? '正在测试并绑定…' : `一键绑定 ${escapeHtml(state.recommendedSshAlias)} 并连接`}
      </button>
    `
    : state.detectedSshAliases.length > 0
      ? `
        <button type="button" class="btn btn-primary btn-block" data-action="auto-detect-bind" ${anyBusy ? 'disabled' : ''}>
          ${autoDetectBusy ? '正在探测 ~/.ssh/config 主机…' : `一键自动识别并绑定 ${escapeHtml(state.environmentName || '远程主机')}`}
        </button>
      `
      : ''

  const chipsSource = autoDetectMatches.length > 0 ? autoDetectMatches : state.detectedSshAliases
  const detectedChipsHtml =
    chipsSource.length > 0
      ? `
        <div class="alias-chips" aria-label="~/.ssh/config 中的 SSH 别名">
          ${chipsSource
            .map((alias) => {
              const isSelected = Boolean(bindAliasInput) && bindAliasInput === alias
              const isAmbiguousPick = autoDetectMatches.length > 0
              return isAmbiguousPick
                ? `<button type="button" class="alias-chip is-active" data-quick-bind-alias="${escapeHtml(alias)}" ${anyBusy ? 'disabled' : ''}>绑定 ${escapeHtml(alias)}</button>`
                : `<button type="button" class="alias-chip${isSelected ? ' is-active' : ''}" data-pick-bind-alias="${escapeHtml(alias)}">${escapeHtml(alias)}</button>`
            })
            .join('')}
        </div>
      `
      : ''

  const errorBoxHtml = bindError
    ? `
      <div class="bind-error-box">
        <div class="bind-error-text">${escapeHtml(bindError.message)}</div>
        ${
          bindError.stage === 'ssh-test'
            ? `<div class="state-actions">
                <button type="button" class="btn btn-xs" data-action="bind-skip-test" ${anyBusy ? 'disabled' : ''}>跳过检测直接保存</button>
              </div>`
            : ''
        }
      </div>
    `
    : ''

  const altSnippet = state.alternateMapping
    ? `
        <div class="snippet-box">
          <code class="snippet-code">${escapeHtml(state.alternateMapping)}</code>
          <button type="button" class="icon-btn icon-btn-sm" data-copy-text="${escapeHtml(state.alternateMapping)}" data-copy-icon-btn="true" data-copy-icon-size="13" title="复制" aria-label="复制">${icon('copy', { size: 13 })}</button>
        </div>`
    : ''

  const dividerLabel =
    autoDetectMatches.length > 0
      ? '匹配到多个主机，点击直接绑定：'
      : primaryBtnHtml
        ? '或从 ~/.ssh/config 选择 / 手动输入：'
        : '输入本机 ~/.ssh/config 别名或 user@host：'

  return `
    <header class="ws-header">
      <div class="ws-title-wrap">
        <span class="ws-status-dot is-unmapped" title="未绑定 SSH"></span>
        <span class="ws-name" title="${escapeHtml(state.path)}">${escapeHtml(state.workspaceName)}</span>
        <span class="ws-meta-label">${escapeHtml(roleLabel)} · 未绑定</span>
      </div>
      <div class="ws-header-actions">
        <button type="button" class="icon-btn" data-action="refresh-all" title="重新检测" aria-label="重新检测">${icon('refreshCw', { size: 13.5 })}</button>
        <button type="button" class="icon-btn${showQuickSettings ? ' is-active' : ''}" data-action="toggle-quick-settings" title="快捷设置" aria-label="快捷设置">${icon('settings', { size: 14 })}</button>
      </div>
    </header>
    ${
      showQuickSettings
        ? renderQuickSettingsDrawer()
        : `
          <div class="state-screen">
            <div class="state-card">
              <div class="state-icon">${icon('server', { size: 20 })}</div>
              <h2 class="state-title">连接远程主机 ${escapeHtml(hostTitle)}</h2>
              <p class="state-desc">${escapeHtml(state.workspaceName)} (${escapeHtml(roleLabel)}) · 绑定后即可直接汇总并打开该远程主机的对话文件。</p>
              <div class="bind-section">
                ${primaryBtnHtml}
                <div class="bind-divider">${dividerLabel}</div>
                ${detectedChipsHtml}
                <form id="custom-bind-form" class="bind-row">
                  <input id="bind-alias-input" class="text-input" type="text" placeholder="输入 SSH 别名或 user@host" value="${escapeHtml(bindAliasInput)}" autocomplete="off" />
                  <button type="submit" class="btn btn-xs" ${anyBusy ? 'disabled' : ''}>${bindBusy ? '连接中…' : '绑定并连接'}</button>
                </form>
                ${errorBoxHtml}
              </div>
              <details class="details-disclosure">
                <summary>查看详情 / 手动配置</summary>
                <div class="details-body">
                  <div class="state-meta">
                    <div class="state-meta-row"><span class="state-meta-label">Host Key:</span><span>${escapeHtml(state.recommendedHostKey)}</span></div>
                    <div class="state-meta-row"><span class="state-meta-label">Host ID:</span><span>${escapeHtml(state.hostId)}</span></div>
                    <div class="state-meta-row"><span class="state-meta-label">远程路径:</span><span>${escapeHtml(state.path)}</span></div>
                  </div>
                  <div class="snippet-box">
                    <code class="snippet-code">${escapeHtml(state.suggestedMapping)}</code>
                    <button type="button" class="icon-btn icon-btn-sm" data-copy-text="${escapeHtml(state.suggestedMapping)}" data-copy-icon-btn="true" data-copy-icon-size="13" title="复制" aria-label="复制">${icon('copy', { size: 13 })}</button>
                  </div>
                  ${altSnippet}
                </div>
              </details>
            </div>
          </div>
        `
    }
  `
}

function renderMentionListPane(state: Extract<WorkspaceStatus, { status: 'active' }>): string {
  const baseFiles = getSessionAndSearchFilteredFiles()
  const counts: Record<CategoryFilter, number> = {
    all: baseFiles.length,
    docs: baseFiles.filter((f) => matchesCategoryFilter(f, 'docs')).length,
    images: baseFiles.filter((f) => matchesCategoryFilter(f, 'images')).length,
    html: baseFiles.filter((f) => matchesCategoryFilter(f, 'html')).length,
    code: baseFiles.filter((f) => matchesCategoryFilter(f, 'code')).length,
    url: baseFiles.filter((f) => matchesCategoryFilter(f, 'url')).length
  }

  const tabs: Array<{ id: CategoryFilter; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'docs', label: '文档' },
    { id: 'images', label: '图片' },
    { id: 'html', label: 'HTML' },
    { id: 'code', label: '代码' },
    { id: 'url', label: 'URL' }
  ]

  const hiddenTooltip =
    hiddenMissingCount > 0
      ? `已自动隐藏 ${hiddenMissingCount} 个不存在的文件，可在 ⚙ 设置中开启显示`
      : ''

  const catTabsHtml = tabs
    .filter((t) => t.id === 'all' || counts[t.id] > 0 || categoryFilter === t.id)
    .map((t) => {
      const countHtml =
        t.id === 'all'
          ? `<span class="cat-count">${counts.all}</span>`
          : counts[t.id] > 0
            ? `<span class="cat-count">${counts[t.id]}</span>`
            : ''
      const titleAttr = t.id === 'all' && hiddenTooltip ? ` title="${escapeHtml(hiddenTooltip)}"` : ''
      return `<button type="button" class="cat-tab${categoryFilter === t.id ? ' is-active' : ''}" data-category="${t.id}"${titleAttr}>${t.label}${countHtml}</button>`
    })
    .join('')

  const sessionById = new Map<string, SessionSummary>()
  for (const s of sessions) {
    sessionById.set(s.sessionId, s)
  }
  const sessionToneMap = buildSessionToneMap(sessions)

  let activeSessionFilterHtml = ''
  if (sessionFilter !== 'all') {
    const activeSession = sessionById.get(sessionFilter) ?? null
    const fallbackMention = activeSession
      ? null
      : mentionedFiles.flatMap((f) => f.mentions).find((m) => m.sessionId === sessionFilter) ?? null
    const activeTone = getSessionToneIndex(sessionFilter, sessionToneMap)
    const activeLabel = formatSessionTagLabel({
      workspaceRole: state.workspaceRole,
      session: activeSession,
      mention: fallbackMention
    })
    activeSessionFilterHtml = `
      <button type="button" class="active-session-filter-pill tag-tone-${activeTone}" data-clear-session-filter="true" title="点击取消对话筛选，显示全部">
        <span class="active-filter-dot" aria-hidden="true"></span>
        <span class="active-filter-label">${escapeHtml(activeLabel)}</span>
        <span class="active-filter-x" aria-hidden="true">${icon('x', { size: 10.5 })}</span>
      </button>
    `
  }

  const filtered = getFilteredFiles(baseFiles)

  const renderEntryRow = (entry: MentionedFileEntry): string => {
    const selected = selectedEntryPath === entry.path
    const iconInfo = getFileIconInfo(entry)
    const lineLabel = entry.lineStart
      ? entry.lineEnd && entry.lineEnd !== entry.lineStart
        ? `#L${entry.lineStart}-${entry.lineEnd}`
        : `#L${entry.lineStart}`
      : ''

    const specialIndicator = entry.protected
      ? `<span class="mention-flag mention-flag-protected">已保护</span>`
      : !entry.exists
        ? `<span class="mention-flag mention-flag-missing">不存在</span>`
        : ''

    const isUrl = isUrlEntry(entry)
    const displayMention =
      (sessionFilter !== 'all'
        ? entry.mentions.find((m) => m.sessionId === sessionFilter) ?? null
        : null) ??
      entry.mentions[0] ??
      null
    const folderLabel = isUrl ? entry.displayPath : compactFolderLabel(entry)
    const countPart = entry.mentionCount > 1 ? `×${entry.mentionCount}` : ''
    const pathParts = [folderLabel, countPart]
    if (!isUrl && !displayMention && entry.pinnedNote) {
      pathParts.push('置顶笔记')
    }
    const line2PathText = pathParts.filter(Boolean).join(' · ')
    const relTime = formatRelativeTime(
      sessionFilter !== 'all' && displayMention?.timestamp
        ? displayMention.timestamp
        : entry.lastMentionedAt
    )
    const copyBtnTitle = isUrl ? '复制链接' : '复制路径'

    let inlineSessionTagHtml = ''
    if (groupMode !== 'session' && displayMention?.sessionId) {
      const tagSessionId = displayMention.sessionId
      const sessionInfo = sessionById.get(tagSessionId) ?? null
      const toneIdx = getSessionToneIndex(tagSessionId, sessionToneMap)
      const tagLabel = formatSessionTagLabel({
        workspaceRole: state.workspaceRole,
        session: sessionInfo,
        mention: displayMention
      })
      const isActiveFilter = sessionFilter === tagSessionId
      const detailTitle =
        sessionInfo && sessionInfo.speaker && sessionInfo.speaker !== sessionInfo.title
          ? `${sessionInfo.speaker} · ${sessionInfo.title}`
          : sessionInfo?.title || displayMention.sessionTitle || tagLabel

      let tagTooltip = isActiveFilter
        ? `当前筛选：${detailTitle}（点击取消筛选，显示全部）`
        : `点击按对话筛选：${detailTitle}`

      if (sessionFilter === 'all' && entry.mentions.length > 1) {
        const seenOtherIds = new Set<string>([tagSessionId])
        const otherLabels: string[] = []
        for (const m of entry.mentions) {
          if (!m.sessionId || seenOtherIds.has(m.sessionId)) {
            continue
          }
          seenOtherIds.add(m.sessionId)
          otherLabels.push(
            formatSessionTagLabel({
              workspaceRole: state.workspaceRole,
              session: sessionById.get(m.sessionId) ?? null,
              mention: m
            })
          )
        }
        if (otherLabels.length > 0) {
          const previewOthers = otherLabels.slice(0, 3).join('、')
          const totalSessions = 1 + otherLabels.length
          tagTooltip = `点击按对话筛选：${detailTitle}（同时在 ${previewOthers} 等 ${totalSessions} 个对话中提及）`
        }
      }

      inlineSessionTagHtml = `<button type="button" class="mention-session-tag tag-tone-${toneIdx}${isActiveFilter ? ' is-active' : ''}" data-session-tag="${escapeHtml(tagSessionId)}" title="${escapeHtml(tagTooltip)}">${escapeHtml(tagLabel)}</button>`
    }

    return `
      <div class="mention-row${selected ? ' is-selected' : ''}${!entry.exists ? ' is-missing' : ''}" data-open-row-path="${escapeHtml(entry.path)}" title="${escapeHtml(entry.path)}">
        <span class="file-icon tone-${iconInfo.tone}">${icon(iconInfo.name, { size: 15 })}</span>
        <div class="mention-row-body">
          <div class="mention-row-line1">
            <div class="mention-row-title-group">
              <button type="button" class="mention-row-title-btn" data-open-row-path="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</button>
              ${lineLabel ? `<span class="mention-line-tag">${escapeHtml(lineLabel)}</span>` : ''}
              ${entry.pinnedNote ? `<span class="mention-pin-icon" title="工作区置顶笔记">${icon('pin', { size: 11 })}</span>` : ''}
              ${specialIndicator}
            </div>
            <div class="mention-row-line1-right">
              ${relTime ? `<span class="mention-row-time">${escapeHtml(relTime)}</span>` : ''}
              <div class="mention-row-actions">
                <button type="button" class="icon-btn icon-btn-xs" data-copy-text="${escapeHtml(entry.path)}" data-copy-icon-btn="true" data-copy-icon-size="13" data-copy-kind="${isUrl ? 'url' : 'path'}" title="${copyBtnTitle}" aria-label="${copyBtnTitle}">${icon('copy', { size: 13 })}</button>
              </div>
            </div>
          </div>
          <div class="mention-row-line2">
            <span class="mention-row-path">${escapeHtml(line2PathText)}</span>
            ${inlineSessionTagHtml}
          </div>
        </div>
      </div>
    `
  }

  let listContentHtml = ''
  if (listError) {
    listContentHtml = `
      <div class="state-screen">
        <div class="empty-state">
          <div class="state-icon is-danger">${icon('alertCircle', { size: 20 })}</div>
          <h3 class="state-title">扫描对话失败</h3>
          <p class="state-desc">${escapeHtml(listError)}</p>
          <div class="state-actions">
            <button type="button" class="btn btn-xs" data-action="refresh-all">${icon('refreshCw', { size: 12 })}重试</button>
          </div>
        </div>
      </div>
    `
  } else if (listLoading && mentionedFiles.length === 0) {
    listContentHtml = `
      <div class="state-screen">
        <div class="empty-state">
          <p class="state-desc">正在汇总对话中提及的文件…</p>
        </div>
      </div>
    `
  } else if (filtered.length === 0) {
    const hasFilters = Boolean(searchQuery.trim() || categoryFilter !== 'all' || sessionFilter !== 'all')
    const allHiddenMissing = !hasFilters && mentionedFiles.length === 0 && hiddenMissingCount > 0
    listContentHtml = `
      <div class="state-screen">
        <div class="empty-state">
          <div class="state-icon">${icon(hasFilters ? 'search' : 'folder', { size: 20 })}</div>
          <h3 class="state-title">${
            hasFilters
              ? '没有匹配的文件'
              : allHiddenMissing
                ? '没有存在的文件'
                : '对话中尚未提及文件'
          }</h3>
          <p class="state-desc">${
            hasFilters
              ? '尝试清空搜索关键词或切换分类与对话筛选。'
              : allHiddenMissing
                ? `已自动隐藏 ${hiddenMissingCount} 个已删除或不存在的文件。`
                : '在对话中提及文档、图片、HTML 或代码路径后会自动汇总到这里。'
          }</p>
          <div class="state-actions">
            ${
              hasFilters
                ? `<button type="button" class="btn btn-xs" data-action="reset-filters">重置筛选</button>`
                : allHiddenMissing
                  ? `<button type="button" class="btn btn-xs" data-action="enable-show-missing">显示不存在的文件</button>
                     <button type="button" class="btn btn-primary btn-xs" data-action="quick-create-notes">${icon('plus', { size: 12 })}创建 NOTES.md</button>`
                  : `<button type="button" class="btn btn-primary btn-xs" data-action="quick-create-notes">${icon('plus', { size: 12 })}创建 NOTES.md</button>
                     <button type="button" class="btn btn-xs" data-action="refresh-all">${icon('refreshCw', { size: 12 })}重新扫描</button>`
            }
          </div>
        </div>
      </div>
    `
  } else if (groupMode === 'time') {
    listContentHtml = `
      <div class="mentions-scroll">
        ${filtered.map(renderEntryRow).join('')}
      </div>
    `
  } else {
    const filesForGrouping =
      sessionFilter !== 'all'
        ? filtered.map((entry) => {
            const matched = entry.mentions.find((m) => m.sessionId === sessionFilter)
            if (!matched || entry.mentions[0] === matched) {
              return entry
            }
            return {
              ...entry,
              lastMentionedAt: matched.timestamp ?? entry.lastMentionedAt,
              mentions: [matched, ...entry.mentions.filter((m) => m !== matched)]
            }
          })
        : filtered
    const groups = groupMentions(filesForGrouping, groupMode, {
      workspaceRole: state.workspaceRole,
      workspacePath: state.path,
      sessions
    })
    listContentHtml = `
      <div class="mentions-scroll">
        ${groups
          .map((group) => {
            const collapsed = collapsedGroups.has(group.key)
            const rel = formatRelativeTime(group.latestMentionedAt)
            const groupSessionId =
              groupMode === 'session' && group.kind === 'session'
                ? group.files[0]?.mentions[0]?.sessionId ||
                  (group.key.startsWith('session:') ? group.key.slice('session:'.length) : '')
                : ''
            const sessionDotHtml = groupSessionId
              ? `<span class="session-color-dot tag-tone-${getSessionToneIndex(groupSessionId, sessionToneMap)}" aria-hidden="true"></span>`
              : ''
            return `
              <section class="topic-group" data-group-section="${escapeHtml(group.key)}">
                <button type="button" class="topic-group-header" data-toggle-group="${escapeHtml(group.key)}" aria-expanded="${collapsed ? 'false' : 'true'}">
                  <span class="topic-group-chevron">${icon(collapsed ? 'chevronRight' : 'chevronDown', { size: 12 })}</span>
                  ${sessionDotHtml}
                  <span class="topic-group-label" title="${escapeHtml(group.label)}">${escapeHtml(group.label)}</span>
                  <span class="topic-group-count">${group.files.length}</span>
                  ${rel ? `<span class="topic-group-time">${escapeHtml(rel)}</span>` : ''}
                </button>
                ${
                  collapsed
                    ? ''
                    : `<div class="topic-group-items">${group.files.map(renderEntryRow).join('')}</div>`
                }
              </section>
            `
          })
          .join('')}
      </div>
    `
  }

  return `
    <div class="filter-bar">
      <div class="filter-top-row">
        <div class="search-box">
          <span class="search-box-icon">${icon('search', { size: 13 })}</span>
          <input id="mention-search" class="search-input" type="text" placeholder="搜索文件、链接、路径或发言…" value="${escapeHtml(searchQuery)}" autocomplete="off" />
          ${
            searchQuery.length > 0
              ? `<button type="button" class="search-clear-btn" data-action="clear-search" title="清空搜索" aria-label="清空搜索">${icon('x', { size: 12 })}</button>`
              : ''
          }
        </div>
        <div class="seg-control" role="tablist" aria-label="文件分组方式">
          <button type="button" class="${groupMode === 'time' ? 'is-selected' : ''}" data-group-mode="time">时间</button>
          <button type="button" class="${groupMode === 'topic' ? 'is-selected' : ''}" data-group-mode="topic">主题</button>
          <button type="button" class="${groupMode === 'session' ? 'is-selected' : ''}" data-group-mode="session">对话</button>
        </div>
      </div>
      <div class="filter-bottom-row">
        <div class="cat-tabs" role="tablist" aria-label="文件分类筛选">${catTabsHtml}</div>
        ${activeSessionFilterHtml}
      </div>
    </div>
    ${listContentHtml}
  `
}

function render(options: { resetListScroll?: boolean } = {}): void {
  const prevActiveEl = document.activeElement as HTMLElement | null
  const prevSearchInput = document.getElementById('mention-search') as HTMLInputElement | null
  const searchFocusState =
    prevSearchInput && prevActiveEl === prevSearchInput
      ? { selectionStart: prevSearchInput.selectionStart, selectionEnd: prevSearchInput.selectionEnd }
      : null
  const prevListScroll = options.resetListScroll
    ? 0
    : (appEl.querySelector<HTMLElement>('.mentions-scroll')?.scrollTop ?? null)

  if (!workspaceStatus) {
    appEl.innerHTML = `<div class="state-screen"><div class="empty-state"><p class="state-desc">正在加载 Work Space…</p></div></div>`
    return
  }
  if (workspaceStatus.status === 'inactive') {
    appEl.innerHTML = renderInactiveScreen(workspaceStatus)
    return
  }
  if (workspaceStatus.status === 'unmapped-remote') {
    appEl.innerHTML = renderUnmappedRemoteScreen(workspaceStatus)
    wireBindAndSettingsForms()
    return
  }

  const active = workspaceStatus
  const roleLabel = roleBadgeLabel(active.workspaceRole)
  const metaText = active.transport.kind === 'local' ? roleLabel : `${roleLabel} · SSH`
  const metaTitle =
    active.transport.kind === 'local'
      ? `${roleLabel} · Local`
      : `${roleLabel} · SSH (${active.transport.alias})`

  const baseRefreshTooltip =
    scannedSessions > 0
      ? `刷新扫描（已扫描 ${scannedSessions} 个对话${listTruncated ? '+' : ''}）`
      : '刷新扫描'
  const refreshTooltip =
    hiddenMissingCount > 0
      ? `${baseRefreshTooltip} · 已自动隐藏 ${hiddenMissingCount} 个不存在的文件，可在 ⚙ 设置中开启显示`
      : baseRefreshTooltip

  const notesAbsent = !hasRootNotesMd()
  const createPlaceholder =
    active.workspaceRole === 'bot'
      ? '例如 NOTES.md 或 memory/topic.md'
      : '例如 NOTES.md 或 notes/summary.md'

  const createBarHtml =
    showCreateBar && !showQuickSettings
      ? `
      <form class="create-bar" id="create-form">
        <div class="create-row">
          <input id="create-path-input" class="text-input" type="text" placeholder="${escapeHtml(createPlaceholder)}" value="${escapeHtml(createPathInput)}" autocomplete="off" />
          <button type="submit" class="btn btn-primary btn-xs">创建</button>
          <button type="button" class="icon-btn icon-btn-sm" data-action="close-create" title="取消" aria-label="取消">${icon('x', { size: 13.5 })}</button>
        </div>
        <div class="create-hint">
          <span>在当前工作区创建 .md 笔记并在 Orca 编辑器打开</span>
          ${notesAbsent ? `<button type="button" class="link-btn" data-action="quick-create-notes">一键创建 NOTES.md</button>` : ''}
        </div>
        ${createError ? `<div class="create-error">${escapeHtml(createError)}</div>` : ''}
      </form>
    `
      : ''

  appEl.innerHTML = `
    <header class="ws-header">
      <div class="ws-title-wrap">
        <span class="ws-status-dot is-connected" title="${escapeHtml(metaTitle)}"></span>
        <span class="ws-name" title="${escapeHtml(active.path)}">${escapeHtml(active.workspaceName)}</span>
        <span class="ws-meta-label" title="${escapeHtml(metaTitle)}">${escapeHtml(metaText)}</span>
      </div>
      <div class="ws-header-actions">
        <button type="button" class="icon-btn${showCreateBar ? ' is-active' : ''}" data-action="toggle-create" title="新建笔记" aria-label="新建笔记">${icon('plus', { size: 14 })}</button>
        <button type="button" class="icon-btn" data-action="refresh-all" title="${escapeHtml(refreshTooltip)}" aria-label="刷新扫描">${icon('refreshCw', { size: 13.5, className: listLoading ? 'is-spinning' : undefined })}</button>
        <button type="button" class="icon-btn${showQuickSettings ? ' is-active' : ''}" data-action="toggle-quick-settings" title="快捷设置" aria-label="快捷设置">${icon('settings', { size: 14 })}</button>
      </div>
    </header>
    ${createBarHtml}
    ${
      showQuickSettings
        ? renderQuickSettingsDrawer()
        : `
          <section class="mentions-pane" aria-label="对话提及的文件汇总">
            ${renderMentionListPane(active)}
          </section>
        `
    }
  `

  wireBindAndSettingsForms()

  // Wire search input
  const searchInput = document.getElementById('mention-search') as HTMLInputElement | null
  if (searchInput) {
    if (searchFocusState) {
      searchInput.focus({ preventScroll: true })
      if (searchFocusState.selectionStart !== null && searchFocusState.selectionEnd !== null) {
        searchInput.setSelectionRange(searchFocusState.selectionStart, searchFocusState.selectionEnd)
      }
    }
    searchInput.addEventListener('input', () => {
      closeFilePopover()
      searchQuery = searchInput.value
      render()
    })
  }

  // Restore list scroll & dismiss floating popover on list scroll
  const nextListScroll = appEl.querySelector<HTMLElement>('.mentions-scroll')
  if (nextListScroll) {
    if (prevListScroll !== null) {
      nextListScroll.scrollTop = prevListScroll
    }
    nextListScroll.addEventListener('scroll', () => {
      closeFilePopover()
    })
  }

  // Wire create note form
  const createForm = document.getElementById('create-form') as HTMLFormElement | null
  const createInput = document.getElementById('create-path-input') as HTMLInputElement | null
  if (createForm && createInput) {
    createInput.addEventListener('input', () => {
      createPathInput = createInput.value
    })
    createForm.addEventListener('submit', (e) => {
      e.preventDefault()
      void createMarkdownNote(createInput.value)
    })
    createInput.focus()
  }
}

function wireBindAndSettingsForms(): void {
  const customBindForm = document.getElementById('custom-bind-form') as HTMLFormElement | null
  const bindInput = document.getElementById('bind-alias-input') as HTMLInputElement | null
  if (customBindForm && bindInput) {
    bindInput.addEventListener('input', () => {
      bindAliasInput = bindInput.value
      bindUserEdited = true
    })
    customBindForm.addEventListener('submit', (e) => {
      e.preventDefault()
      if (workspaceStatus?.status === 'unmapped-remote') {
        void performSshBind(workspaceStatus.recommendedHostKey, bindInput.value)
      }
    })
  }

  const qsSshForm = document.getElementById('qs-ssh-form') as HTMLFormElement | null
  const qsHostKeyEl = document.getElementById('qs-host-key') as HTMLInputElement | null
  const qsAliasEl = document.getElementById('qs-ssh-alias') as HTMLInputElement | null
  if (qsSshForm && qsHostKeyEl && qsAliasEl) {
    qsHostKeyEl.addEventListener('input', () => {
      qsAddHostKey = qsHostKeyEl.value
    })
    qsAliasEl.addEventListener('input', () => {
      qsAddAlias = qsAliasEl.value
    })
    qsSshForm.addEventListener('submit', (e) => {
      e.preventDefault()
      void performSshBind(qsHostKeyEl.value, qsAliasEl.value, { fromDrawer: true })
    })
  }

  const qsMaxEl = document.getElementById('qs-max-sessions') as HTMLInputElement | null
  if (qsMaxEl) {
    qsMaxEl.addEventListener('input', () => {
      qsMaxSessionsDraft = qsMaxEl.value
    })
  }
}

// Floating File Action Popover click handler
popoverEl.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null
  if (!target) {
    return
  }

  const copyBtn = target.closest<HTMLButtonElement>('[data-fap-copy]')
  if (copyBtn) {
    event.stopPropagation()
    const text = copyBtn.dataset.fapCopy ?? ''
    const copyLabel = copyBtn.dataset.fapCopyLabel || '路径'
    void copyTextToClipboard(text).then((ok) => {
      if (ok) {
        showToast(`已复制${copyLabel}`)
        flashCopyButtonIcon(copyBtn, 13.5)
      } else {
        showToast('复制失败')
      }
    })
    return
  }

  const settingsBtn = target.closest<HTMLElement>('[data-fap-settings]')
  if (settingsBtn) {
    event.stopPropagation()
    closeFilePopover()
    void openQuickSettingsDrawer()
    return
  }

  const actionBtn = target.closest<HTMLButtonElement>('[data-fap-action]')
  if (actionBtn && !actionBtn.disabled && popoverEntryPath) {
    event.stopPropagation()
    const action = actionBtn.dataset.fapAction as
      | 'open-file'
      | 'open-default'
      | 'reveal-finder'
      | 'open-url'
      | 'copy-url'
      | undefined
    const entry = mentionedFiles.find((f) => f.path === popoverEntryPath)
    closeFilePopover()
    if (entry && action) {
      void runDirectOpenAction(entry, action)
    }
  }
})

// Delegated click handlers inside main app
appEl.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null
  if (!target) {
    return
  }

  const copyTextBtn = target.closest<HTMLButtonElement>('[data-copy-text]')
  if (copyTextBtn) {
    event.stopPropagation()
    const text = copyTextBtn.dataset.copyText ?? ''
    const isIconBtn = copyTextBtn.dataset.copyIconBtn === 'true'
    const iconSize = Number(copyTextBtn.dataset.copyIconSize || 13.5)
    const copyKind = copyTextBtn.dataset.copyKind
    void copyTextToClipboard(text).then((ok) => {
      if (ok) {
        showToast(copyKind === 'url' ? '已复制链接' : isIconBtn ? '已复制路径' : '已复制到剪贴板')
        if (isIconBtn) {
          flashCopyButtonIcon(copyTextBtn, iconSize)
        }
      } else {
        showToast('复制失败')
      }
    })
    return
  }

  const catBtn = target.closest<HTMLElement>('[data-category]')
  if (catBtn) {
    const nextCat = catBtn.dataset.category as CategoryFilter | undefined
    if (nextCat) {
      closeFilePopover()
      categoryFilter = nextCat
      render()
    }
    return
  }

  const clearSessionFilterBtn = target.closest<HTMLElement>('[data-clear-session-filter]')
  if (clearSessionFilterBtn) {
    event.stopPropagation()
    closeFilePopover()
    sessionFilter = 'all'
    render({ resetListScroll: true })
    return
  }

  const sessionTagBtn = target.closest<HTMLElement>('[data-session-tag]')
  if (sessionTagBtn) {
    event.stopPropagation()
    const tagId = sessionTagBtn.dataset.sessionTag
    if (tagId) {
      closeFilePopover()
      if (tagId === 'all' || sessionFilter === tagId) {
        sessionFilter = 'all'
      } else {
        sessionFilter = tagId
      }
      render({ resetListScroll: true })
    }
    return
  }

  const groupModeBtn = target.closest<HTMLElement>('[data-group-mode]')
  if (groupModeBtn) {
    const nextMode = groupModeBtn.dataset.groupMode as FileGroupMode | undefined
    if (nextMode === 'time' || nextMode === 'topic' || nextMode === 'session') {
      void setGroupModeSetting(nextMode)
    }
    return
  }

  const toggleGroupBtn = target.closest<HTMLElement>('[data-toggle-group]')
  if (toggleGroupBtn) {
    const gKey = toggleGroupBtn.dataset.toggleGroup
    if (gKey) {
      closeFilePopover()
      if (collapsedGroups.has(gKey)) {
        collapsedGroups.delete(gKey)
      } else {
        collapsedGroups.add(gKey)
      }
      render()
    }
    return
  }

  if (target.closest('.mention-row-actions')) {
    return
  }

  const rowEl = target.closest<HTMLElement>('.mention-row[data-open-row-path]')
  if (rowEl) {
    const fp = rowEl.dataset.openRowPath
    const entry = fp ? mentionedFiles.find((f) => f.path === fp) : null
    if (!entry) {
      return
    }
    const hasPrimaryMod = event.metaKey || event.ctrlKey
    if (isUrlEntry(entry)) {
      if (hasPrimaryMod) {
        event.preventDefault()
        closeFilePopover()
        void runDirectOpenAction(entry, 'open-url')
        return
      }
      event.stopPropagation()
      openFilePopover(entry, rowEl)
      return
    }
    if (hasPrimaryMod && event.shiftKey) {
      event.preventDefault()
      closeFilePopover()
      void runDirectOpenAction(entry, 'open-default')
      return
    }
    if (hasPrimaryMod) {
      event.preventDefault()
      closeFilePopover()
      void runDirectOpenAction(entry, 'open-file')
      return
    }
    // Plain click opens/toggles Orca-native File Action Popover!
    event.stopPropagation()
    openFilePopover(entry, rowEl)
    return
  }

  const quickBindAliasBtn = target.closest<HTMLElement>('[data-quick-bind-alias]')
  if (quickBindAliasBtn) {
    const alias = quickBindAliasBtn.dataset.quickBindAlias
    if (alias && workspaceStatus?.status === 'unmapped-remote') {
      void performSshBind(workspaceStatus.recommendedHostKey, alias)
    }
    return
  }

  const pickBindAliasBtn = target.closest<HTMLElement>('[data-pick-bind-alias]')
  if (pickBindAliasBtn) {
    const alias = pickBindAliasBtn.dataset.pickBindAlias
    if (alias) {
      bindAliasInput = alias
      bindUserEdited = true
      bindError = null
      render()
    }
    return
  }

  const qsPickAliasBtn = target.closest<HTMLElement>('[data-qs-pick-alias]')
  if (qsPickAliasBtn) {
    const alias = qsPickAliasBtn.dataset.qsPickAlias
    if (alias) {
      qsAddAlias = alias
      qsBindError = null
      render()
    }
    return
  }

  const removeSshBtn = target.closest<HTMLElement>('[data-remove-ssh-key]')
  if (removeSshBtn) {
    const key = removeSshBtn.dataset.removeSshKey
    if (key) {
      void performRemoveSshMapping(key)
    }
    return
  }

  const actionEl = target.closest<HTMLElement>('[data-action]')
  if (!actionEl) {
    return
  }
  switch (actionEl.dataset.action) {
    case 'toggle-quick-settings':
      if (showQuickSettings) {
        showQuickSettings = false
        render()
      } else {
        void openQuickSettingsDrawer()
      }
      break
    case 'close-quick-settings':
      showQuickSettings = false
      render()
      break
    case 'one-click-bind':
      if (workspaceStatus?.status === 'unmapped-remote' && workspaceStatus.recommendedSshAlias) {
        void performSshBind(workspaceStatus.recommendedHostKey, workspaceStatus.recommendedSshAlias)
      }
      break
    case 'auto-detect-bind':
      void performAutoDetectSsh()
      break
    case 'bind-skip-test':
      if (bindError) {
        void performSshBind(bindError.hostKey, bindError.alias, { skipTest: true })
      }
      break
    case 'qs-bind-skip-test':
      if (qsBindError) {
        void performSshBind(qsBindError.hostKey, qsBindError.alias, {
          skipTest: true,
          fromDrawer: true
        })
      }
      break
    case 'save-qs-general':
      void saveQuickScanCount()
      break
    case 'toggle-show-missing':
      void setShowMissingFilesSetting(!(quickSettings?.showMissingFiles ?? false))
      break
    case 'enable-show-missing':
      void setShowMissingFilesSetting(true)
      break
    case 'refresh-all':
      closeFilePopover()
      void loadWorkspaceState(true)
      break
    case 'toggle-create':
      closeFilePopover()
      showCreateBar = !showCreateBar
      createError = null
      render()
      break
    case 'close-create':
      showCreateBar = false
      createError = null
      render()
      break
    case 'quick-create-notes':
      closeFilePopover()
      void createMarkdownNote('NOTES.md')
      break
    case 'clear-search':
      closeFilePopover()
      searchQuery = ''
      render()
      document.getElementById('mention-search')?.focus()
      break
    case 'reset-filters':
      closeFilePopover()
      searchQuery = ''
      categoryFilter = 'all'
      sessionFilter = 'all'
      render()
      break
  }
})

// Dismiss popover on click outside or window resize
document.addEventListener('click', (event) => {
  if (popoverEl.hidden) {
    return
  }
  const target = event.target as HTMLElement | null
  if (target && popoverEl.contains(target)) {
    return
  }
  closeFilePopover()
})

window.addEventListener('resize', () => {
  closeFilePopover()
})

// Keyboard shortcuts: Escape closes popover -> create bar -> settings -> search
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!popoverEl.hidden) {
      closeFilePopover()
      return
    }
    if (showCreateBar) {
      showCreateBar = false
      createError = null
      render()
      return
    }
    if (showQuickSettings) {
      showQuickSettings = false
      render()
      return
    }
    if (document.activeElement?.id === 'mention-search' && searchQuery) {
      searchQuery = ''
      render()
    }
  }
})

// Theme updates from Orca host
orca.on('theme', (theme) => {
  document.documentElement.classList.toggle('dark', theme.colorScheme === 'dark')
  document.documentElement.classList.toggle('light', theme.colorScheme === 'light')
})

// Worker push events
orca.plugin.on('workspace.stateChanged', (nextState) => {
  applyWorkspaceStatus(nextState)
})

orca.plugin.on('workspace.filesChanged', (payload) => {
  if (!workspaceStatus || workspaceStatus.status !== 'active') {
    return
  }
  if (payload.workspaceId !== workspaceStatus.workspaceId) {
    return
  }
  void refreshMentions({ silent: true })
})

// Initial load
void loadWorkspaceState(true)
