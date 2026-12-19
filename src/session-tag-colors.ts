import type { MentionProvenance, SessionSummary, WorkspaceRole } from './protocol'

export const SESSION_TAG_TONE_COUNT = 8

export function hashSessionTone(sessionId: string): number {
  let hash = 2166136261
  for (let i = 0; i < sessionId.length; i += 1) {
    hash ^= sessionId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % SESSION_TAG_TONE_COUNT
}

/**
 * Assigns tones 0..7 in session order so the first 8 distinct sessions in a
 * workspace always receive 8 visually distinct colors with zero collisions.
 */
export function buildSessionToneMap(
  sessions: ReadonlyArray<{ sessionId: string }>
): Map<string, number> {
  const map = new Map<string, number>()
  let nextTone = 0
  for (const s of sessions) {
    const id = s.sessionId?.trim()
    if (!id || map.has(id)) {
      continue
    }
    map.set(id, nextTone % SESSION_TAG_TONE_COUNT)
    nextTone += 1
  }
  return map
}

export function getSessionToneIndex(
  sessionId: string,
  toneMap: ReadonlyMap<string, number>
): number {
  const mapped = toneMap.get(sessionId)
  if (mapped !== undefined) {
    return mapped
  }
  return hashSessionTone(sessionId)
}

export function formatSessionTagLabel(options: {
  workspaceRole: WorkspaceRole
  session?: Pick<SessionSummary, 'title' | 'speaker'> | null
  mention?: Pick<MentionProvenance, 'sessionTitle' | 'speaker'> | null
}): string {
  const { workspaceRole, session, mention } = options
  const sessionSpeaker = session?.speaker?.trim() || ''
  const sessionTitle = session?.title?.trim() || ''
  const mentionSpeaker =
    mention?.speaker?.trim() && mention.speaker.trim() !== 'User' ? mention.speaker.trim() : ''
  const mentionTitle = mention?.sessionTitle?.trim() || ''

  if (workspaceRole === 'group') {
    return sessionSpeaker || mentionSpeaker || sessionTitle || mentionTitle || '对话'
  }
  return sessionTitle || mentionTitle || sessionSpeaker || mentionSpeaker || '对话'
}
