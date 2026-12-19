import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import type { CliExecFileFn } from './paired-resolver'
import { discoverLocalMentions } from './session-discovery'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe('discoverLocalMentions multi-session deduplication', () => {
  test('deduplicates mentions by sessionId (newest per session) so repeated mentions in Session B never evict Session A while keeping total mentionCount', async () => {
    const base = await makeTempDir('ws-local-dedup-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'bot-ws')
    await fs.mkdir(wsDir, { recursive: true })

    const sharedDoc = path.join(wsDir, 'SOUL.md')
    await fs.writeFile(sharedDoc, '# Soul\n', 'utf8')

    // Session A ("Home"): 1 earlier mention
    const sessionAPath = path.join(realBase, 'session-home.jsonl')
    await fs.writeFile(
      sessionAPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T08:00:00Z',
        content: `Initial read of ${sharedDoc}`
      }),
      'utf8'
    )

    // Session B ("Tidy-up"): 4 newer mentions of the exact same file
    const sessionBPath = path.join(realBase, 'session-tidy.jsonl')
    await fs.writeFile(
      sessionBPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:00:00Z',
          content: `Tidy pass 1 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:10:00Z',
          content: `Tidy pass 2 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:20:00Z',
          content: `Tidy pass 3 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:30:00Z',
          content: `Tidy pass 4 ${sharedDoc}`
        })
      ].join('\n'),
      'utf8'
    )

    const fakeCliExec: CliExecFileFn = (_file, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: {
            hits: [
              {
                agent: 'antigravity',
                sessionId: 'sess-tidy',
                title: 'Tidy-up',
                cwd: wsDir,
                updatedAt: '2026-12-18T09:30:00Z',
                source: { presence: 'present', filePath: sessionBPath }
              },
              {
                agent: 'antigravity',
                sessionId: 'sess-home',
                title: 'Home',
                cwd: wsDir,
                updatedAt: '2026-12-18T08:00:00Z',
                source: { presence: 'present', filePath: sessionAPath }
              }
            ]
          }
        }),
        ''
      )
    }

    const { result } = await discoverLocalMentions({
      workspaceId: 'ws-bot',
      workspaceName: 'Test Bot',
      workspacePath: wsDir,
      workspaceRole: 'bot',
      editableRootDirs: [wsDir],
      maxSessions: 15,
      homeDir: realBase,
      execFileImpl: fakeCliExec
    })

    assert.equal(result.scannedSessions, 2)
    assert.equal(result.files.length, 1)
    const entry = result.files[0]
    assert.equal(entry.path, sharedDoc)
    assert.equal(entry.mentionCount, 5)
    assert.equal(entry.mentions.length, 2)
    assert.equal(entry.mentions[0].sessionId, 'sess-tidy')
    assert.equal(entry.mentions[0].timestamp, '2026-12-18T09:30:00Z')
    assert.equal(entry.mentions[1].sessionId, 'sess-home')
    assert.equal(entry.mentions[1].timestamp, '2026-12-18T08:00:00Z')
  })

  test('prioritizes existing files over missing/deleted files when capping large mention lists', async () => {
    const base = await makeTempDir('ws-local-cap-priority-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'ws')
    await fs.mkdir(wsDir, { recursive: true })

    const existingA = path.join(wsDir, 'real-a.md')
    const existingB = path.join(wsDir, 'real-b.md')
    const missingNewer1 = path.join(wsDir, 'deleted-1.md')
    const missingNewer2 = path.join(wsDir, 'deleted-2.md')
    await fs.writeFile(existingA, '# A\n', 'utf8')
    await fs.writeFile(existingB, '# B\n', 'utf8')

    const sessionPath = path.join(realBase, 'sess.jsonl')
    await fs.writeFile(
      sessionPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T08:00:00Z',
          content: `Older existing ${existingA} and ${existingB}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T12:00:00Z',
          content: `Newer deleted ${missingNewer1} and ${missingNewer2}`
        })
      ].join('\n'),
      'utf8'
    )

    const fakeCliExec: CliExecFileFn = (_file, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: {
            hits: [
              {
                agent: 'antigravity',
                sessionId: 'sess-cap',
                title: 'Cap Test',
                cwd: wsDir,
                updatedAt: '2026-12-18T12:00:00Z',
                source: { presence: 'present', filePath: sessionPath }
              }
            ]
          }
        }),
        ''
      )
    }

    const { result } = await discoverLocalMentions({
      workspaceId: 'ws-cap',
      workspaceName: 'ws',
      workspacePath: wsDir,
      workspaceRole: 'folder',
      editableRootDirs: [wsDir],
      maxSessions: 15,
      maxFiles: 2,
      homeDir: realBase,
      execFileImpl: fakeCliExec
    })

    assert.equal(result.truncated, true)
    assert.equal(result.files.length, 2)
    assert.equal(result.files.every((f) => f.exists), true)
    const returnedPaths = new Set(result.files.map((f) => f.path))
    assert.ok(returnedPaths.has(existingA))
    assert.ok(returnedPaths.has(existingB))
  })

  test('extracts and deduplicates conversation URLs with readable names, entryKind url, and multi-session tracking', async () => {
    const base = await makeTempDir('ws-local-urls-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'ws')
    await fs.mkdir(wsDir, { recursive: true })

    const s1Path = path.join(realBase, 's1.jsonl')
    await fs.writeFile(
      s1Path,
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-18T08:00:00Z',
        content: '看看 https://github.com/org/orca/pull/88 和 https://docs.bun.sh/guides/test'
      }),
      'utf8'
    )
    const s2Path = path.join(realBase, 's2.jsonl')
    await fs.writeFile(
      s2Path,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T09:00:00Z',
        content: '更新了 [Orca PR 88](https://github.com/org/orca/pull/88) 与 [Bun 测试指南](https://docs.bun.sh/guides/test)'
      }),
      'utf8'
    )

    const fakeCliExec: CliExecFileFn = (_file, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: {
            hits: [
              {
                agent: 'antigravity',
                sessionId: 'url-s2',
                title: 'Session 2',
                cwd: wsDir,
                updatedAt: '2026-12-18T09:00:00Z',
                source: { presence: 'present', filePath: s2Path }
              },
              {
                agent: 'antigravity',
                sessionId: 'url-s1',
                title: 'Session 1',
                cwd: wsDir,
                updatedAt: '2026-12-18T08:00:00Z',
                source: { presence: 'present', filePath: s1Path }
              }
            ]
          }
        }),
        ''
      )
    }

    const { result, allowedReadPaths } = await discoverLocalMentions({
      workspaceId: 'ws-urls',
      workspaceName: 'ws',
      workspacePath: wsDir,
      workspaceRole: 'folder',
      editableRootDirs: [wsDir],
      maxSessions: 15,
      homeDir: realBase,
      execFileImpl: fakeCliExec
    })

    assert.equal(result.files.length, 2)
    const byUrl = new Map(result.files.map((f) => [f.path, f]))
    const pr = byUrl.get('https://github.com/org/orca/pull/88')
    assert.ok(pr)
    assert.equal(pr.entryKind, 'url')
    assert.equal(pr.category, 'url')
    assert.equal(pr.exists, true)
    assert.equal(pr.name, 'Orca PR 88')
    assert.equal(pr.displayPath, 'github.com/org/orca/pull/88')
    assert.equal(pr.ext, '')
    assert.equal(pr.inWorkspace, false)
    assert.equal(pr.canOpenInOrcaEditor, false)
    assert.equal(pr.canEdit, false)
    assert.equal(pr.mentionCount, 2)
    assert.equal(pr.mentions.length, 2)
    assert.equal(allowedReadPaths.has('https://github.com/org/orca/pull/88'), false)
  })
})
