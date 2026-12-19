import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import { createLocalWorkspaceNote } from './local-fs'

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

describe('local workspace note creation and path safety', () => {
  test('createLocalWorkspaceNote creates nested .md inside workspace and blocks duplicates, traversal, and symlink escapes', async () => {
    const wsRoot = await makeTempDir('ws-note-create-')
    const outside = await makeTempDir('ws-note-outside-')
    await fs.symlink(outside, path.join(wsRoot, 'escape-dir'))

    const created = await createLocalWorkspaceNote(wsRoot, {
      workspaceId: 'ws-1',
      relPath: 'notes/meeting.md',
      content: '# Meeting\n'
    })
    assert.equal(created.ok, true)

    const dup = await createLocalWorkspaceNote(wsRoot, {
      workspaceId: 'ws-1',
      relPath: 'notes/meeting.md',
      content: '# Duplicate\n'
    })
    assert.equal(dup.ok, false)

    await assert.rejects(() =>
      createLocalWorkspaceNote(wsRoot, {
        workspaceId: 'ws-1',
        relPath: '../escape.md',
        content: 'nope'
      })
    )
    await assert.rejects(
      () =>
        createLocalWorkspaceNote(wsRoot, {
          workspaceId: 'ws-1',
          relPath: 'escape-dir/pwn.md',
          content: 'nope'
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )
  })
})
