// Shared panel <-> worker contract for Work Space (Conversation-Mentioned Files Hub).

export type FileGroupMode = 'time' | 'topic' | 'session'

export type WorkspaceRole = 'group' | 'bot' | 'repo' | 'folder'

export type FileCategory = 'markdown' | 'image' | 'html' | 'json' | 'code' | 'text' | 'url' | 'other'

export type MentionEntryKind = 'file' | 'url'

export type WorkspaceTransport =
  | { kind: 'local' }
  | { kind: 'ssh'; alias: string }

export type WorkspaceStatus =
  | {
      status: 'inactive'
      reason: 'no-workspace' | 'not-found' | 'invalid-ssh-alias'
      workspaceName: string | null
      workspaceKind: 'worktree' | 'folder' | null
      path: string | null
      hostId: string | null
      detail?: string
      defaultGroupMode: FileGroupMode
    }
  | {
      status: 'unmapped-remote'
      workspaceId: string
      workspaceName: string
      workspaceRole: WorkspaceRole
      path: string
      hostId: string
      environmentName?: string | null
      suggestedMapping: string
      alternateMapping?: string
      detectedSshAliases: string[]
      recommendedSshAlias: string | null
      recommendedHostKey: string
      defaultGroupMode: FileGroupMode
    }
  | {
      status: 'active'
      workspaceId: string
      workspaceName: string
      workspaceRole: WorkspaceRole
      path: string
      hostId: string | null
      environmentName?: string | null
      transport: WorkspaceTransport
      defaultGroupMode: FileGroupMode
    }

export type MentionProvenance = {
  sessionId: string
  sessionTitle: string
  speaker: string
  role: 'user' | 'assistant'
  timestamp: string | null
  snippet: string
}

export type MentionedFileEntry = {
  entryKind: MentionEntryKind
  path: string
  displayPath: string
  name: string
  ext: string
  category: FileCategory
  exists: boolean
  size: number | null
  mtimeMs: number | null
  canEdit: boolean
  canOpenInOrcaEditor: boolean
  protected: boolean
  pinnedNote: boolean
  inWorkspace: boolean
  relPathInWorkspace: string | null
  mentionCount: number
  lastMentionedAt: string | null
  lineStart?: number
  lineEnd?: number
  mentions: MentionProvenance[]
}

export type SessionSummary = {
  sessionId: string
  title: string
  agent: string
  speaker: string | null
  updatedAt: string | null
  mentionCount: number
}

export type ListMentionsResult = {
  workspaceId: string
  files: MentionedFileEntry[]
  sessions: SessionSummary[]
  scannedSessions: number
  truncated: boolean
  hiddenMissingCount: number
}

export type CreateNoteInput = {
  workspaceId: string
  relPath: string
  content?: string
}

export type CreateNoteResult =
  | {
      ok: true
      filePath: string
      relPath: string
      size: number
      mtimeMs: number
      hash: string
    }
  | {
      ok: false
      conflict: true
      filePath: string
      relPath: string
      currentMtimeMs: number
      currentHash: string
      currentContent?: string
      message: string
    }

export type SaveSshMappingInput = {
  hostKey: string
  alias: string
  skipTest?: boolean
}

export type SaveSshMappingResult =
  | {
      ok: true
      hostKey: string
      alias: string
      state: WorkspaceStatus
    }
  | {
      ok: false
      stage: 'validation' | 'ssh-test'
      error: string
    }

export type RemoveSshMappingInput = {
  hostKey: string
}

export type RemoveSshMappingResult = {
  ok: true
  state: WorkspaceStatus
}

export type AutoDetectSshAliasInput = {
  workspaceId?: string
}

export type AutoDetectSshAliasResult =
  | {
      ok: true
      hostKey: string
      matchedAlias: string
      testedCount: number
      state: WorkspaceStatus
    }
  | {
      ok: false
      stage: 'ambiguous'
      matches: string[]
      testedCount: number
      reachableCount: number
      error: string
    }
  | {
      ok: false
      stage: 'not-found' | 'unavailable'
      testedCount: number
      reachableCount: number
      error: string
    }

export type OpenInEditorInput = {
  workspaceId: string
  filePath: string
  lineStart?: number
  fallbackToExternal?: boolean
}

export type OpenInEditorResult =
  | {
      opened: true
      mode: 'orca-editor'
      workspaceName: string
    }
  | {
      opened: true
      mode: 'external-app'
      fallbackFromOrca: true
    }
  | {
      opened: true
      mode: 'revealed-in-finder'
      reason: 'executable-guard' | 'requested-reveal'
      fallbackFromOrca: true
    }
  | {
      opened: true
      mode: 'remote-temp-external'
      fallbackFromOrca: true
    }
  | {
      opened: false
      reason: string
    }

export type OpenExternallyInput = {
  workspaceId: string
  filePath: string
  revealOnly?: boolean
}

export type OpenUrlInput = {
  url: string
}

export type OpenUrlResult =
  | {
      ok: true
    }
  | {
      ok: false
      error: string
    }

export type OpenExternallyResult =
  | {
      opened: true
      mode: 'external-app'
    }
  | {
      opened: true
      mode: 'revealed-in-finder'
      reason: 'executable-guard' | 'requested-reveal'
    }
  | {
      opened: true
      mode: 'remote-temp-external'
    }
  | {
      opened: true
      mode: 'remote-temp-revealed'
    }
  | {
      opened: false
      reason: string
    }

export type QuickSettingsSnapshot = {
  sshMappings: { key: string; alias: string }[]
  detectedSshAliases: string[]
  defaultGroupMode: FileGroupMode
  maxSessionsToScan: number
  showMissingFiles: boolean
}

export type UpdateQuickSettingsInput = {
  defaultGroupMode?: FileGroupMode
  maxSessionsToScan?: number
  showMissingFiles?: boolean
}

export type UpdateQuickSettingsResult = {
  settings: QuickSettingsSnapshot
  state: WorkspaceStatus
}

export type FilesChangedEvent = {
  workspaceId: string
  reason: 'fs-watch' | 'create' | 'refresh' | 'settings'
}

declare module 'orca' {
  interface PluginRequests {
    'workspace.getState': {
      input?: { refresh?: boolean }
      output: WorkspaceStatus
    }
    'workspace.listMentions': {
      input: { workspaceId: string; refresh?: boolean }
      output: ListMentionsResult
    }
    'workspace.listFiles': {
      input: { workspaceId: string; refresh?: boolean }
      output: ListMentionsResult
    }
    'workspace.createNote': {
      input: CreateNoteInput
      output: CreateNoteResult
    }
    'workspace.createFile': {
      input: CreateNoteInput
      output: CreateNoteResult
    }
    'workspace.openInEditor': {
      input: OpenInEditorInput
      output: OpenInEditorResult
    }
    'workspace.openExternally': {
      input: OpenExternallyInput
      output: OpenExternallyResult
    }
    'workspace.openUrl': {
      input: OpenUrlInput
      output: OpenUrlResult
    }
    'workspace.copyText': {
      input: { text: string }
      output: { ok: true }
    }
    'workspace.saveSshMapping': {
      input: SaveSshMappingInput
      output: SaveSshMappingResult
    }
    'workspace.removeSshMapping': {
      input: RemoveSshMappingInput
      output: RemoveSshMappingResult
    }
    'workspace.autoDetectSshAlias': {
      input?: AutoDetectSshAliasInput
      output: AutoDetectSshAliasResult
    }
    'workspace.getQuickSettings': {
      input?: Record<string, never>
      output: QuickSettingsSnapshot
    }
    'workspace.updateQuickSettings': {
      input: UpdateQuickSettingsInput
      output: UpdateQuickSettingsResult
    }
  }

  interface PluginPanelEvents {
    'workspace.stateChanged': WorkspaceStatus
    'workspace.filesChanged': FilesChangedEvent
  }
}
