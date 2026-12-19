import { assert, describe, test } from 'orca/testing'
import type { MentionedFileEntry } from './protocol'
import { classifyMentionTopic, groupMentions } from './topic-classifier'

function makeFile(overrides: Partial<MentionedFileEntry> = {}): MentionedFileEntry {
  return {
    entryKind: 'file',
    path: '/Users/alice/docs/sample.md',
    displayPath: '~/docs/sample.md',
    name: 'sample.md',
    ext: '.md',
    category: 'markdown',
    exists: true,
    size: 120,
    mtimeMs: 1700000000000,
    canEdit: false,
    canOpenInOrcaEditor: false,
    protected: false,
    pinnedNote: false,
    inWorkspace: false,
    relPathInWorkspace: null,
    mentionCount: 1,
    lastMentionedAt: '2026-12-18T10:00:00Z',
    mentions: [
      {
        sessionId: 'sess-home',
        sessionTitle: 'Home',
        speaker: 'antigravity',
        role: 'assistant',
        timestamp: '2026-12-18T10:00:00Z',
        snippet: 'sample.md'
      }
    ],
    ...overrides
  }
}

const botCtx = {
  workspaceRole: 'bot' as const,
  workspacePath: '/Users/alice/.orca/bots/plugin-creator'
}

describe('offline topic classifier', () => {
  test('classifies protected, pinned notes, named sessions, and generic-session path categories deterministically', () => {
    // 1. Protected overrides everything
    const secret = makeFile({
      path: '/Users/alice/.ssh/config',
      protected: true,
      pinnedNote: true
    })
    assert.deepEqual(classifyMentionTopic(secret, botCtx), {
      key: 'protected',
      label: '受保护系统文件',
      kind: 'protected',
      priority: 90
    })

    // 2. Pinned note
    const note = makeFile({
      path: '/Users/alice/.orca/bots/plugin-creator/NOTES.md',
      pinnedNote: true
    })
    assert.deepEqual(classifyMentionTopic(note, botCtx), {
      key: 'pinned-notes',
      label: '工作区笔记',
      kind: 'note',
      priority: 0
    })

    // 2b. URL entries under generic Home session group cleanly by GitHub repo or hostname
    const ghUrl = makeFile({
      entryKind: 'url',
      path: 'https://github.com/openai/codex/pull/42',
      displayPath: 'github.com/openai/codex/pull/42',
      name: 'openai/codex#42',
      ext: '',
      category: 'url'
    })
    assert.deepEqual(classifyMentionTopic(ghUrl, botCtx), {
      key: 'url-repo:openai/codex',
      label: '网页 · openai/codex',
      kind: 'project',
      priority: 22
    })
    const docsUrl = makeFile({
      entryKind: 'url',
      path: 'https://docs.anthropic.com/en/docs/overview',
      displayPath: 'docs.anthropic.com/en/docs/overview',
      name: 'Anthropic Docs',
      ext: '',
      category: 'url'
    })
    assert.deepEqual(classifyMentionTopic(docsUrl, botCtx), {
      key: 'url-host:docs.anthropic.com',
      label: '网页 · docs.anthropic.com',
      kind: 'folder',
      priority: 45
    })

    // 3. Meaningful named session title
    const namedSessFile = makeFile({
      path: '/Users/alice/Downloads/report.md',
      mentions: [
        {
          sessionId: 's-map',
          sessionTitle: '查看 Session Map 说明并验证插件',
          speaker: 'antigravity',
          role: 'assistant',
          timestamp: '2026-12-18T12:00:00Z',
          snippet: 'report.md'
        }
      ]
    })
    assert.deepEqual(classifyMentionTopic(namedSessFile, botCtx), {
      key: 'session:查看 session map 说明并验证插件',
      label: '查看 Session Map 说明并验证插件',
      kind: 'session',
      priority: 10
    })

    // 4. Generic session titles fall through to path rules
    for (const genericTitle of [
      'Home',
      '对话',
      'New Chat',
      'Untitled',
      'Tidy-up',
      'Getting set up',
      'First Run Setup',
      'First-Run Bot Setup: Helper'
    ]) {
      const f = makeFile({
        path: '/Users/alice/Developer/repos/my-app/src/index.ts',
        mentions: [
          {
            sessionId: 's-gen',
            sessionTitle: genericTitle,
            speaker: 'User',
            role: 'user',
            timestamp: '2026-12-18T11:00:00Z',
            snippet: 'index.ts'
          }
        ]
      })
      assert.equal(classifyMentionTopic(f, botCtx).label, '项目 · my-app')
    }

    // 5. Path-based rules
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/.orca/bots/group-research/NOTES.md' }),
        botCtx
      ).label,
      '群工作区文件'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/.orca/bots/plugin-creator/SOUL.md' }),
        botCtx
      ).label,
      'Bot 设定与记忆'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/Projects/demo-app/README.md' }),
        botCtx
      ).label,
      '项目 · demo-app'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/Developer/state/orca-session-map-handover/run1/REPORT.md' }),
        botCtx
      ).label,
      '专题 · orca-session-map-handover'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({
          path: '/Users/alice/Library/Application Support/orca/chat-scratch/abc/worker_done.md'
        }),
        botCtx
      ).label,
      '任务报告与附件'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/Downloads/archive.zip' }),
        botCtx
      ).label,
      '下载与桌面文件'
    )
    assert.equal(
      classifyMentionTopic(
        makeFile({ path: '/Users/alice/custom-notes/idea.md' }),
        botCtx
      ).label,
      '目录 · custom-notes'
    )
  })

  test('groupMentions orders topic, session, and time modes accurately', () => {
    const fNote = makeFile({
      path: '/Users/alice/.orca/bots/plugin-creator/NOTES.md',
      name: 'NOTES.md',
      pinnedNote: true,
      lastMentionedAt: '2026-12-18T08:00:00Z'
    })
    const fSecret = makeFile({
      path: '/Users/alice/.ssh/config',
      name: 'config',
      protected: true,
      lastMentionedAt: '2026-12-18T15:00:00Z'
    })
    const fRepo = makeFile({
      path: '/Users/alice/Developer/repos/work-space/src/worker.ts',
      name: 'worker.ts',
      lastMentionedAt: '2026-12-18T14:00:00Z'
    })
    const fDownload1 = makeFile({
      path: '/Users/alice/Downloads/a.zip',
      name: 'a.zip',
      lastMentionedAt: '2026-12-18T13:00:00Z'
    })
    const fDownload2 = makeFile({
      path: '/Users/alice/Downloads/b.txt',
      name: 'b.txt',
      lastMentionedAt: '2026-12-18T12:00:00Z'
    })
    const fNamed = makeFile({
      path: '/Users/alice/Developer/state/handover/REPORT.md',
      name: 'REPORT.md',
      lastMentionedAt: '2026-12-18T13:00:00Z',
      mentions: [
        {
          sessionId: 'sess-named',
          sessionTitle: '验证 Session Map',
          speaker: 'BotAlpha',
          role: 'assistant',
          timestamp: '2026-12-18T13:00:00Z',
          snippet: 'REPORT.md'
        }
      ]
    })

    const input = [fSecret, fRepo, fDownload1, fNamed, fDownload2, fNote]

    // Time mode: single flat group preserving input order
    const timeGroups = groupMentions(input, 'time', botCtx)
    assert.equal(timeGroups.length, 1)
    assert.equal(timeGroups[0].files.length, 6)

    // Topic mode: pinned note first, protected last, middle sorted by latestMentionedAt desc then count desc
    const topicGroups = groupMentions(input, 'topic', botCtx)
    assert.equal(topicGroups[0].key, 'pinned-notes')
    assert.equal(topicGroups[topicGroups.length - 1].key, 'protected')
    // Middle groups: work-space (14:00) -> downloads (13:00, 2 files) -> 验证 Session Map (13:00, 1 file)
    assert.deepEqual(
      topicGroups.slice(1, -1).map((g) => g.label),
      ['项目 · work-space', '下载与桌面文件', '验证 Session Map']
    )

    // Session mode in Group chat attributes speaking Bot
    const groupGroups = groupMentions([fNamed, fRepo], 'session', {
      workspaceRole: 'group',
      workspacePath: '/Users/alice/.orca/bots/group-demo',
      sessions: [
        {
          sessionId: 'sess-named',
          title: '验证 Session Map',
          agent: 'antigravity',
          speaker: 'BotAlpha',
          updatedAt: '2026-12-18T13:00:00Z',
          mentionCount: 1
        }
      ]
    })
    assert.equal(groupGroups.length, 2)
    assert.equal(groupGroups[1].label, 'BotAlpha · 验证 Session Map')
  })
})
