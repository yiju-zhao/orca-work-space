import { assert, describe, test } from 'orca/testing'
import {
  SESSION_TAG_TONE_COUNT,
  buildSessionToneMap,
  formatSessionTagLabel,
  getSessionToneIndex,
  hashSessionTone
} from './session-tag-colors'

describe('session tag color assignment and labels', () => {
  test('assigns 8 distinct tones in session order before wrapping modulo 8', () => {
    const sessions = Array.from({ length: 10 }, (_, idx) => ({
      sessionId: `sess-${idx}`
    }))
    const map = buildSessionToneMap(sessions)
    const first8 = sessions.slice(0, SESSION_TAG_TONE_COUNT).map((s) => getSessionToneIndex(s.sessionId, map))
    assert.deepEqual(first8, [0, 1, 2, 3, 4, 5, 6, 7])
    assert.equal(getSessionToneIndex('sess-8', map), 0)
    assert.equal(getSessionToneIndex('sess-9', map), 1)
  })

  test('falls back to deterministic hash tone 0..7 for unseen session IDs', () => {
    const map = buildSessionToneMap([{ sessionId: 'known-1' }])
    const t1 = getSessionToneIndex('unseen-session-xyz', map)
    const t2 = getSessionToneIndex('unseen-session-xyz', map)
    assert.equal(t1, t2)
    assert.equal(t1, hashSessionTone('unseen-session-xyz'))
    assert.ok(t1 >= 0 && t1 < SESSION_TAG_TONE_COUNT)
  })

  test('formats concise non-empty tag labels for group and non-group workspaces', () => {
    assert.equal(
      formatSessionTagLabel({
        workspaceRole: 'group',
        session: { title: 'Design Plan', speaker: 'Project | Design Bot' }
      }),
      'Project | Design Bot'
    )
    assert.equal(
      formatSessionTagLabel({
        workspaceRole: 'bot',
        session: { title: 'Daily Sync', speaker: 'Research Bot' }
      }),
      'Daily Sync'
    )
    assert.equal(
      formatSessionTagLabel({
        workspaceRole: 'repo',
        mention: { sessionTitle: '', speaker: 'User' }
      }),
      '对话'
    )
  })
})
