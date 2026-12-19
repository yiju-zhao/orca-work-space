import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { CliExecFileFn } from './paired-resolver'
import type { SshExecFileFn } from './remote-ssh'
import * as main from './worker'

const tempDirs: string[] = []

async function makeTempBase(prefix: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(base)
  return base
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

function assertStrictJsonValue(val: unknown, loc = 'root'): void {
  if (val === null || typeof val === 'string' || typeof val === 'boolean') {
    return
  }
  if (typeof val === 'number') {
    assert.ok(Number.isFinite(val), `Non-finite number (${String(val)}) at ${loc}`)
    return
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      assert.notEqual(val[i], undefined, `Array element undefined at ${loc}[${i}]`)
      assertStrictJsonValue(val[i], `${loc}[${i}]`)
    }
    return
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `Explicit undefined property at ${loc}.${k}`)
      assertStrictJsonValue(v, `${loc}.${k}`)
    }
    return
  }
  assert.fail(`Non-JSON value of type ${typeof val} at ${loc}`)
}

describe('toStrictJsonValue sanitizer', () => {
  test('strips nested undefined keys and replaces non-finite numbers cleanly', () => {
    const dirty = {
      a: 1,
      b: undefined,
      nested: { x: 'ok', y: undefined, z: Number.NaN, inf: Number.POSITIVE_INFINITY },
      arr: [1, undefined, { inner: undefined, keep: true }]
    }
    const clean = main.toStrictJsonValue(dirty)
    assertStrictJsonValue(clean, 'toStrictJsonValue')
    assert.deepEqual(clean, {
      a: 1,
      nested: { x: 'ok', z: null, inf: null },
      arr: [1, null, { keep: true }]
    })
  })
})

describe('worker integration via mountWorker (Conversation-Mentioned Files Hub)', () => {
  test('activates for all workspace kinds, aggregates conversation mentions, enforces read/edit/credential boundaries, and opens local files in editor', async () => {
    const base = await makeTempBase('orca-hub-test-')
    const realBase = await fs.realpath(base)
    const fakeHome = path.join(realBase, 'home')
    const repoDir = path.join(realBase, 'repo')
    const groupDir = path.join(fakeHome, '.orca', 'bots', 'group-design-review')
    const outsideDir = path.join(realBase, 'outside')
    const transcriptsDir = path.join(realBase, 'transcripts')

    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true })
    await fs.mkdir(groupDir, { recursive: true })
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.mkdir(transcriptsDir, { recursive: true })
    await fs.mkdir(path.join(fakeHome, '.ssh'), { recursive: true })

    // Workspace files & external files
    const repoMd = path.join(repoDir, 'DESIGN.md')
    const repoCode = path.join(repoDir, 'src', 'index.ts')
    const repoScript = path.join(repoDir, 'deploy.sh')
    const repoUnmentioned = path.join(repoDir, 'UNMENTIONED.md')
    const externalDoc = path.join(outsideDir, 'paper-notes.md')
    const groupExtraDoc = path.join(groupDir, 'CROSS_WS.md')
    const sshKey = path.join(fakeHome, '.ssh', 'id_rsa')

    await fs.writeFile(repoMd, '# Design v1\n', 'utf8')
    await fs.writeFile(repoCode, 'export const ok = true\n', 'utf8')
    await fs.writeFile(repoScript, '#!/bin/sh\necho hi\n', 'utf8')
    await fs.writeFile(repoUnmentioned, '# Secret unmentioned\n', 'utf8')
    await fs.writeFile(externalDoc, '# External readonly\n', 'utf8')
    await fs.writeFile(groupExtraDoc, '# Cross workspace doc\n', 'utf8')
    await fs.writeFile(sshKey, 'PRIVATE KEY DATA\n', 'utf8')

    // Transcript for repo workspace
    const repoTranscript = path.join(transcriptsDir, 'repo-chat.jsonl')
    await fs.writeFile(
      repoTranscript,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-17T20:00:00Z',
          content: `<USER_REQUEST>Review [DESIGN.md](file://${repoMd}) and ${externalDoc} and ${groupExtraDoc} and ${repoScript} and ${sshKey} and /home/ubuntu/exp/plot.png</USER_REQUEST>`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T20:05:00Z',
          content: 'Checked `src/index.ts` and updated DESIGN.md.'
        })
      ].join('\n'),
      'utf8'
    )

    // Group transcript vs private Bot Home transcript that merely references group name
    const groupMemberTranscript = path.join(transcriptsDir, 'group-member.jsonl')
    const groupDoc = path.join(groupDir, 'SUMMARY.md')
    await fs.writeFile(groupDoc, '# Group Summary\n', 'utf8')
    await fs.writeFile(
      groupMemberTranscript,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-17T21:00:00Z',
          content:
            'You are responding in the shared group "Group | design-review" as "Project | Design Bot". Share the latest summary.'
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T21:01:00Z',
          content: `Posted [SUMMARY.md](file://${groupDoc}).`
        })
      ].join('\n'),
      'utf8'
    )

    const privateHomeTranscript = path.join(transcriptsDir, 'private-home.jsonl')
    const privateDoc = path.join(outsideDir, 'private-leak.md')
    await fs.writeFile(privateDoc, '# Private\n', 'utf8')
    await fs.writeFile(
      privateHomeTranscript,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T21:02:00Z',
        content: `Earlier in "Group | design-review" I wrote ${privateDoc}.`
      }),
      'utf8'
    )

    const fileOpenCalls: Array<readonly string[]> = []
    let failLocalFileOpenCli = false
    const fakeCliExec: CliExecFileFn = (_file, args, _options, callback) => {
      if (args[0] === 'file' && args[1] === 'open') {
        fileOpenCalls.push(args)
        if (failLocalFileOpenCli) {
          callback(new Error('renderer_unavailable'), '', 'renderer_unavailable')
          return
        }
        callback(null, JSON.stringify({ ok: true, result: { opened: true } }), '')
        return
      }
      if (args[0] === 'search') {
        const pathIdx = args.indexOf('--path')
        if (pathIdx !== -1 && args[pathIdx + 1] === repoDir) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              result: {
                hits: [
                  {
                    agent: 'antigravity',
                    sessionId: 'sess-repo-1',
                    title: 'Repo Session',
                    cwd: repoDir,
                    updatedAt: '2026-12-17T20:05:00Z',
                    source: { presence: 'present', filePath: repoTranscript }
                  }
                ]
              }
            }),
            ''
          )
          return
        }
        if (args[1]?.includes('Group | design-review')) {
          callback(
            null,
            JSON.stringify({
              ok: true,
              result: {
                hits: [
                  {
                    agent: 'antigravity',
                    sessionId: 'sess-group-1',
                    title: 'Group Chat',
                    cwd: path.join(fakeHome, '.orca', 'bots', 'design-bot'),
                    updatedAt: '2026-12-17T21:01:00Z',
                    source: { presence: 'present', filePath: groupMemberTranscript }
                  },
                  {
                    agent: 'antigravity',
                    sessionId: 'sess-private-1',
                    title: 'Private Home Chat',
                    cwd: path.join(fakeHome, '.orca', 'bots', 'design-bot'),
                    updatedAt: '2026-12-17T21:02:00Z',
                    source: { presence: 'present', filePath: privateHomeTranscript }
                  }
                ]
              }
            }),
            ''
          )
          return
        }
      }
      callback(null, JSON.stringify({ ok: true, result: { hits: [] } }), '')
    }

    const workspaces = [
      {
        id: 'ws-repo',
        kind: 'worktree' as const,
        name: 'my-repo',
        path: repoDir,
        branch: 'main',
        hostId: 'local'
      },
      {
        id: 'ws-group',
        kind: 'folder' as const,
        name: 'design-review',
        path: groupDir,
        branch: null,
        hostId: 'local'
      }
    ]

    let currentContext: {
      workspaceId?: string
      branch: string
      displayName: string
      terminals: { id: string; title?: string }[]
    } | null = null

    const host = mockHost({
      settings: {
        remoteHostSshMap: '',
        maxSessionsToScan: 15
      },
      results: {
        'workspace.readContext': () => currentContext,
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.open': () => ({ opened: true }),
        'editor.open': () => ({ opened: true })
      }
    })

    const externalOpenCalls: Array<{ file: string; args: readonly string[] }> = []
    const fakeExternalOpenExec: main.ExternalOpenExecFileFn = (file, args, _opts, cb) => {
      externalOpenCalls.push({ file, args })
      cb(null, '', '')
    }

    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = main.activateWithDeps(orca, {
            cliExecFile: fakeCliExec,
            externalOpenExecFile: fakeExternalOpenExec,
            platform: 'darwin',
            homeDir: fakeHome,
            createMultiWatcher: () => ({ dispose() {} })
          })
        },
        deactivate: () => {
          cleanup?.()
          cleanup = null
        }
      },
      { host }
    )

    // 1. Null context -> inactive
    const s0 = await worker.request('workspace.getState', { refresh: true })
    assertStrictJsonValue(s0, 'getState(inactive)')
    assert.equal(s0.status, 'inactive')

    // 2. Git worktree -> ACTIVE with workspaceRole: 'repo'!
    currentContext = { workspaceId: 'ws-repo', branch: 'main', displayName: 'my-repo', terminals: [] }
    await worker.emit('workspace.changed', { context: currentContext })
    const sRepo = await worker.request('workspace.getState')
    assertStrictJsonValue(sRepo, 'getState(repo)')
    assert.equal(sRepo.status, 'active')
    if (sRepo.status !== 'active') return
    assert.equal(sRepo.workspaceRole, 'repo')

    const listed = await worker.request('workspace.listMentions', { workspaceId: 'ws-repo' })
    assertStrictJsonValue(listed, 'listMentions(repo)')
    assert.equal(listed.scannedSessions, 1)
    const byPath = new Map(listed.files.map((f) => [f.path, f]))

    assert.equal(byPath.get(repoMd)?.inWorkspace, true)
    assert.equal(byPath.get(repoMd)?.canOpenInOrcaEditor, true)
    assert.equal(byPath.get(repoCode)?.canOpenInOrcaEditor, true)
    assert.equal(byPath.get(groupExtraDoc)?.canOpenInOrcaEditor, true) // registered cross-workspace!
    assert.equal(byPath.get(externalDoc)?.canOpenInOrcaEditor, false) // outside all registered workspaces
    assert.equal(byPath.get(externalDoc)?.exists, true) // existing out-of-workspace file still shown!
    assert.equal(byPath.get(sshKey)?.protected, true) // sensitive credential flagged
    assert.equal(byPath.get(sshKey)?.canOpenInOrcaEditor, false)
    // Default showMissingFiles === false hides non-existent paths and reports hiddenMissingCount accurately
    assert.equal(byPath.has('/home/ubuntu/exp/plot.png'), false)
    assert.equal(listed.hiddenMissingCount, 1)
    assert.equal(byPath.has(repoUnmentioned), false)

    // Enabling showMissingFiles via updateQuickSettings persists and reveals missing paths with hiddenMissingCount: 0
    const enabledMissing = await worker.request('workspace.updateQuickSettings', {
      showMissingFiles: true
    })
    assertStrictJsonValue(enabledMissing, 'updateQuickSettings(showMissingFiles:true)')
    assert.equal(enabledMissing.settings.showMissingFiles, true)
    assert.equal(host.data().settings.showMissingFiles, true)

    const listedWithMissing = await worker.request('workspace.listMentions', { workspaceId: 'ws-repo' })
    assertStrictJsonValue(listedWithMissing, 'listMentions(repo-show-missing)')
    assert.equal(listedWithMissing.hiddenMissingCount, 0)
    const byPathWithMissing = new Map(listedWithMissing.files.map((f) => [f.path, f]))
    assert.equal(byPathWithMissing.get('/home/ubuntu/exp/plot.png')?.exists, false)

    // Disabling showMissingFiles hides missing paths again cleanly
    const disabledMissing = await worker.request('workspace.updateQuickSettings', {
      showMissingFiles: false
    })
    assertStrictJsonValue(disabledMissing, 'updateQuickSettings(showMissingFiles:false)')
    assert.equal(disabledMissing.settings.showMissingFiles, false)
    assert.equal(host.data().settings.showMissingFiles, false)
    const listedHiddenAgain = await worker.request('workspace.listMentions', { workspaceId: 'ws-repo' })
    assertStrictJsonValue(listedHiddenAgain, 'listMentions(repo-hide-missing-again)')
    assert.equal(listedHiddenAgain.hiddenMissingCount, 1)
    assert.equal(listedHiddenAgain.files.every((f) => f.exists), true)

    // Security Gate: Arbitrary non-mentioned file is REJECTED on openInEditor!
    await assert.rejects(
      () => worker.request('workspace.openInEditor', { workspaceId: 'ws-repo', filePath: repoUnmentioned }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )

    const opened = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: repoCode,
      lineStart: 28,
      fallbackToExternal: true
    })
    assertStrictJsonValue(opened, 'openInEditor(active)')
    assert.deepEqual(opened, { opened: true, mode: 'orca-editor', workspaceName: 'my-repo' })
    assert.deepEqual(fileOpenCalls[0], [
      'file',
      'open',
      '--path',
      'src/index.ts',
      '--worktree',
      'ws-repo',
      '--line',
      '28',
      '--focus',
      '--json'
    ])

    // Cross-workspace openInEditor passes matched workspaceId + --focus via execFile CLI!
    const openedCross = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: groupExtraDoc,
      fallbackToExternal: true
    })
    assertStrictJsonValue(openedCross, 'openInEditor(cross-workspace)')
    assert.deepEqual(openedCross, {
      opened: true,
      mode: 'orca-editor',
      workspaceName: 'design-review'
    })
    assert.deepEqual(fileOpenCalls[1], [
      'file',
      'open',
      '--path',
      'CROSS_WS.md',
      '--worktree',
      'ws-group',
      '--focus',
      '--json'
    ])

    // When CLI open fails, cross-workspace fallback calls workspace.open + editor.open cleanly
    failLocalFileOpenCli = true
    const openedCrossFallback = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: groupExtraDoc,
      fallbackToExternal: true
    })
    assertStrictJsonValue(openedCrossFallback, 'openInEditor(cross-workspace-fallback)')
    assert.deepEqual(openedCrossFallback, {
      opened: true,
      mode: 'orca-editor',
      workspaceName: 'design-review'
    })
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws-group' }])
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-group', path: 'CROSS_WS.md' }])
    failLocalFileOpenCli = false

    // Sensitive credential file is REJECTED on openInEditor!
    await assert.rejects(
      () =>
        worker.request('workspace.openInEditor', {
          workspaceId: 'ws-repo',
          filePath: sshKey,
          fallbackToExternal: true
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )

    // File outside ALL registered workspaces with fallbackToExternal: false (or omitted) returns clear reason without calling external open
    const openedOutsideNoFallback = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: externalDoc,
      fallbackToExternal: false
    })
    assertStrictJsonValue(openedOutsideNoFallback, 'openInEditor(outside-no-fallback)')
    assert.equal(openedOutsideNoFallback.opened, false)
    assert.equal(externalOpenCalls.length, 0)

    const openedOutsideDefaultNoFallback = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: externalDoc
    })
    assertStrictJsonValue(openedOutsideDefaultNoFallback, 'openInEditor(outside-default)')
    assert.equal(openedOutsideDefaultNoFallback.opened, false)
    assert.equal(externalOpenCalls.length, 0)

    // File outside ALL registered workspaces with fallbackToExternal: true opens externally automatically (never fallbackToPanel!)
    const openedOutsideFallback = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: externalDoc,
      fallbackToExternal: true
    })
    assertStrictJsonValue(openedOutsideFallback, 'openInEditor(outside-fallback-external)')
    assert.deepEqual(openedOutsideFallback, {
      opened: true,
      mode: 'external-app',
      fallbackFromOrca: true
    })
    assert.deepEqual(externalOpenCalls[0], { file: 'open', args: ['--', externalDoc] })

    // External open: safe local mentioned file uses `open -- <realPath>`
    const extOpenOk = await worker.request('workspace.openExternally', {
      workspaceId: 'ws-repo',
      filePath: externalDoc
    })
    assertStrictJsonValue(extOpenOk, 'openExternally(safe)')
    assert.deepEqual(extOpenOk, { opened: true, mode: 'external-app' })
    assert.deepEqual(externalOpenCalls[1], { file: 'open', args: ['--', externalDoc] })

    // External open: executable/script (.sh) triggers safety guard -> `open -R -- <realPath>` (reveal only!)
    const extOpenScript = await worker.request('workspace.openExternally', {
      workspaceId: 'ws-repo',
      filePath: repoScript
    })
    assertStrictJsonValue(extOpenScript, 'openExternally(script-guard)')
    assert.deepEqual(extOpenScript, {
      opened: true,
      mode: 'revealed-in-finder',
      reason: 'executable-guard'
    })
    assert.deepEqual(externalOpenCalls[2], { file: 'open', args: ['-R', '--', repoScript] })

    // External open: explicit revealOnly
    const extOpenReveal = await worker.request('workspace.openExternally', {
      workspaceId: 'ws-repo',
      filePath: repoMd,
      revealOnly: true
    })
    assertStrictJsonValue(extOpenReveal, 'openExternally(revealOnly)')
    assert.deepEqual(extOpenReveal, {
      opened: true,
      mode: 'revealed-in-finder',
      reason: 'requested-reveal'
    })
    assert.deepEqual(externalOpenCalls[3], { file: 'open', args: ['-R', '--', repoMd] })

    // External open: non-mentioned path and sensitive credential file REJECTED!
    const callCountBeforeReject = externalOpenCalls.length
    await assert.rejects(
      () =>
        worker.request('workspace.openExternally', {
          workspaceId: 'ws-repo',
          filePath: repoUnmentioned
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )
    await assert.rejects(
      () =>
        worker.request('workspace.openExternally', {
          workspaceId: 'ws-repo',
          filePath: sshKey
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )
    assert.equal(externalOpenCalls.length, callCountBeforeReject)

    // Create workspace note pins it at top and opens cleanly in Orca editor immediately
    const created = await worker.request('workspace.createNote', {
      workspaceId: 'ws-repo',
      relPath: 'NOTES.md',
      content: '# My Notes\n'
    })
    assertStrictJsonValue(created, 'createNote')
    assert.equal(created.ok, true)
    if (!created.ok) return
    const openedNote = await worker.request('workspace.openInEditor', {
      workspaceId: 'ws-repo',
      filePath: created.filePath,
      fallbackToExternal: true
    })
    assertStrictJsonValue(openedNote, 'openInEditor(createdNote)')
    assert.deepEqual(openedNote, { opened: true, mode: 'orca-editor', workspaceName: 'my-repo' })
    const listedAfterNote = await worker.request('workspace.listMentions', { workspaceId: 'ws-repo' })
    assertStrictJsonValue(listedAfterNote, 'listMentions(afterNote)')
    assert.equal(listedAfterNote.files[0].name, 'NOTES.md')
    assert.equal(listedAfterNote.files[0].pinnedNote, true)

    const qs = await worker.request('workspace.getQuickSettings')
    assertStrictJsonValue(qs, 'getQuickSettings')
    assert.equal(qs.defaultGroupMode, 'time')
    assert.equal(qs.showMissingFiles, false)

    // 3. Switch to Group workspace: verifies strict group transcript filter & speaker attribution!
    currentContext = {
      workspaceId: 'ws-group',
      branch: '',
      displayName: 'design-review',
      terminals: []
    }
    await worker.emit('workspace.changed', { context: currentContext })
    const sGroup = await worker.request('workspace.getState')
    assert.equal(sGroup.status, 'active')
    if (sGroup.status !== 'active') return
    assert.equal(sGroup.workspaceRole, 'group')

    const groupMentions = await worker.request('workspace.listMentions', { workspaceId: 'ws-group' })
    assertStrictJsonValue(groupMentions, 'listMentions(group)')
    assert.equal(groupMentions.scannedSessions, 1) // Private Bot Home chat excluded!
    assert.equal(groupMentions.files.length, 1)
    assert.equal(groupMentions.files[0].path, groupDoc)
    assert.equal(groupMentions.files[0].mentions[0].speaker, 'Project | Design Bot')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('resolves paired-server workspaces via pairedResolver and maps SSH alias by environmentName', async () => {
    const previewTempRoot = await makeTempBase('orca-remote-preview-tmp-')
    const pairedContext = {
      workspaceId: 'folder:11111111-2222-3333-4444-555555555555',
      branch: '',
      displayName: 'Project | Research Bot',
      terminals: []
    }

    const host = mockHost({
      settings: {
        remoteHostSshMap: ''
      },
      results: {
        'workspace.readContext': () => pairedContext,
        'workspace.list': () => ({ workspaces: [], truncated: false })
      }
    })

    const fakePairedResolver = {
      async resolve(workspaceId: string) {
        if (workspaceId !== pairedContext.workspaceId) {
          return null
        }
        return {
          id: pairedContext.workspaceId,
          kind: 'folder' as const,
          name: 'Project | Research Bot',
          project: 'Bots',
          path: '/Users/alice/.orca/bots/research-bot',
          branch: null,
          hostId: 'runtime:env-mac-mini',
          runtimeHostId: 'runtime:rt-mac-mini',
          environmentName: 'mac-mini'
        }
      },
      async listEnvironmentWorkspaces(envSelector: string) {
        if (envSelector !== 'mac-mini') {
          return []
        }
        return [
          {
            id: pairedContext.workspaceId,
            kind: 'folder' as const,
            name: 'Project | Research Bot',
            project: 'Bots',
            path: '/Users/alice/.orca/bots/research-bot',
            branch: null,
            hostId: 'runtime:env-mac-mini',
            runtimeHostId: 'runtime:rt-mac-mini',
            environmentName: 'mac-mini'
          },
          {
            id: 'repo-mini::/Users/alice/dev/demo-app',
            kind: 'worktree' as const,
            name: 'demo-app',
            project: 'demo-app',
            path: '/Users/alice/dev/demo-app',
            branch: 'main',
            hostId: 'runtime:env-mac-mini',
            runtimeHostId: 'runtime:rt-mac-mini',
            environmentName: 'mac-mini'
          }
        ]
      },
      clearCache() {}
    }

    let cleanup: (() => void) | null = null
    let sshTestShouldSucceed = false
    const pairedSearchCalls: Array<readonly string[]> = []
    const pairedFileOpenCalls: Array<readonly string[]> = []
    const remoteExternalOpenCalls: Array<{ file: string; args: readonly string[] }> = []
    let capturedRemoteStdin: Record<string, unknown> | null = null
    const readPreviewCalls: string[] = []

    const fakeRemoteExternalExec: main.ExternalOpenExecFileFn = (file, args, _opts, cb) => {
      remoteExternalOpenCalls.push({ file, args })
      cb(null, '', '')
    }

    const fakePairedCliExec: CliExecFileFn = (_file, args, _options, callback) => {
      if (args[0] === 'file' && args[1] === 'open') {
        pairedFileOpenCalls.push(args)
        callback(null, JSON.stringify({ ok: true, result: { opened: true } }), '')
        return
      }
      if (args[0] === 'search') {
        pairedSearchCalls.push(args)
        callback(
          null,
          JSON.stringify({
            ok: true,
            result: {
              hits: [
                {
                  agent: 'antigravity',
                  sessionId: 'remote-agy-42',
                  title: 'Remote Research',
                  cwd: '/Users/alice/.orca/bots/research-bot',
                  updatedAt: '2026-12-18T12:00:00Z',
                  source: { presence: 'omitted', filePath: null }
                }
              ]
            }
          }),
          ''
        )
        return
      }
      callback(null, JSON.stringify({ ok: true, result: { hits: [] } }), '')
    }

    const fakeSshExec: SshExecFileFn = (_file, args, _options, callback) => {
      const proc = new EventEmitter() as ChildProcess
      const stdin = new PassThrough()
      ;(proc as unknown as { stdin: PassThrough }).stdin = stdin
      if (args[args.length - 1] === 'true') {
        if (sshTestShouldSucceed) {
          callback(null, '', '')
        } else {
          callback(new Error('exit 255'), '', 'Connection refused\n')
        }
        return proc
      }
      const chunks: Buffer[] = []
      stdin.on('data', (c: Buffer) => chunks.push(c))
      stdin.on('end', () => {
        const parsedReq = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        if (parsedReq.op === 'readPreviewBytes') {
          const reqPath = String(parsedReq.filePath || '')
          readPreviewCalls.push(reqPath)
          const body = reqPath.endsWith('SOUL.md') ? '# Remote Soul\n' : 'Remote temp preview content\n'
          callback(
            null,
            JSON.stringify({
              ok: true,
              data: {
                filePath: reqPath,
                name: path.posix.basename(reqPath),
                size: Buffer.byteLength(body, 'utf8'),
                base64: Buffer.from(body, 'utf8').toString('base64')
              }
            }),
            ''
          )
          return
        }
        capturedRemoteStdin = parsedReq
        callback(
          null,
          JSON.stringify({
            ok: true,
            data: {
              files: [
                {
                  path: '/Users/alice/.orca/bots/research-bot/SOUL.md',
                  displayPath: 'SOUL.md',
                  name: 'SOUL.md',
                  ext: '.md',
                  category: 'markdown',
                  exists: true,
                  size: 120,
                  mtimeMs: 1700000000000,
                  canEdit: false,
                  canOpenInOrcaEditor: false,
                  protected: false,
                  pinnedNote: false,
                  inWorkspace: true,
                  relPathInWorkspace: 'SOUL.md',
                  mentionCount: 1,
                  lastMentionedAt: '2026-12-18T12:00:00Z',
                  mentions: [
                    {
                      sessionId: 'remote-agy-42',
                      sessionTitle: 'Remote Research',
                      speaker: 'antigravity',
                      role: 'assistant',
                      timestamp: '2026-12-18T12:00:00Z',
                      snippet: 'SOUL.md'
                    }
                  ]
                },
                {
                  path: '/Users/alice/dev/demo-app/src/main.ts',
                  displayPath: '~/dev/demo-app/src/main.ts',
                  name: 'main.ts',
                  ext: '.ts',
                  category: 'code',
                  exists: true,
                  size: 80,
                  mtimeMs: 1700000000000,
                  canEdit: false,
                  canOpenInOrcaEditor: false,
                  protected: false,
                  pinnedNote: false,
                  inWorkspace: false,
                  relPathInWorkspace: null,
                  mentionCount: 1,
                  lastMentionedAt: '2026-12-18T12:00:00Z',
                  mentions: [
                    {
                      sessionId: 'remote-agy-42',
                      sessionTitle: 'Remote Research',
                      speaker: 'antigravity',
                      role: 'assistant',
                      timestamp: '2026-12-18T12:00:00Z',
                      snippet: 'main.ts'
                    }
                  ]
                },
                {
                  path: '/tmp/unregistered-remote.txt',
                  displayPath: '/tmp/unregistered-remote.txt',
                  name: 'unregistered-remote.txt',
                  ext: '.txt',
                  category: 'text',
                  exists: true,
                  size: 40,
                  mtimeMs: 1700000000000,
                  canEdit: false,
                  canOpenInOrcaEditor: false,
                  protected: false,
                  pinnedNote: false,
                  inWorkspace: false,
                  relPathInWorkspace: null,
                  mentionCount: 1,
                  lastMentionedAt: '2026-12-18T12:00:00Z',
                  mentions: [
                    {
                      sessionId: 'remote-agy-42',
                      sessionTitle: 'Remote Research',
                      speaker: 'antigravity',
                      role: 'assistant',
                      timestamp: '2026-12-18T12:00:00Z',
                      snippet: 'unregistered'
                    }
                  ]
                },
                {
                  path: '/Users/alice/.orca/bots/research-bot/deploy.sh',
                  displayPath: 'deploy.sh',
                  name: 'deploy.sh',
                  ext: '.sh',
                  category: 'code',
                  exists: true,
                  size: 32,
                  mtimeMs: 1700000000000,
                  canEdit: false,
                  canOpenInOrcaEditor: false,
                  protected: false,
                  pinnedNote: false,
                  inWorkspace: true,
                  relPathInWorkspace: 'deploy.sh',
                  mentionCount: 1,
                  lastMentionedAt: '2026-12-18T12:00:00Z',
                  mentions: [
                    {
                      sessionId: 'remote-agy-42',
                      sessionTitle: 'Remote Research',
                      speaker: 'antigravity',
                      role: 'assistant',
                      timestamp: '2026-12-18T12:00:00Z',
                      snippet: 'deploy.sh'
                    }
                  ]
                }
              ],
              sessions: [
                {
                  sessionId: 'remote-agy-42',
                  title: 'Remote Research',
                  agent: 'antigravity',
                  speaker: null,
                  updatedAt: '2026-12-18T12:00:00Z',
                  mentionCount: 1
                }
              ],
              scannedSessions: 1,
              truncated: false
            }
          }),
          ''
        )
      })
      return proc
    }

    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = main.activateWithDeps(orca, {
            pairedResolver: fakePairedResolver,
            cliExecFile: fakePairedCliExec,
            sshExecFile: fakeSshExec,
            externalOpenExecFile: fakeRemoteExternalExec,
            platform: 'darwin',
            tempDir: previewTempRoot,
            discoverAliases: async () => ['gpu-server', 'mac-mini']
          })
        },
        deactivate: () => {
          cleanup?.()
          cleanup = null
        }
      },
      { host }
    )

    const unmapped = await worker.request('workspace.getState', { refresh: true })
    assert.equal(unmapped.status, 'unmapped-remote')
    if (unmapped.status === 'unmapped-remote') {
      assert.equal(unmapped.workspaceRole, 'bot')
      assert.equal(unmapped.hostId, 'runtime:env-mac-mini')
      assert.equal(unmapped.environmentName, 'mac-mini')
      assert.equal(unmapped.suggestedMapping, 'runtime:env-mac-mini=mac-mini')
      assert.equal(unmapped.alternateMapping, 'mac-mini=mac-mini')
      assert.deepEqual(unmapped.detectedSshAliases, ['mac-mini', 'gpu-server'])
      assert.equal(unmapped.recommendedSshAlias, 'mac-mini')
      assert.equal(unmapped.recommendedHostKey, 'mac-mini')
    }

    // 1. Validation rejection does not persist
    const badAlias = await worker.request('workspace.saveSshMapping', {
      hostKey: 'mac-mini',
      alias: '-oProxyCommand=evil'
    })
    assert.equal(badAlias.ok, false)
    if (!badAlias.ok) {
      assert.equal(badAlias.stage, 'validation')
    }
    assert.equal(host.data().settings.remoteHostSshMap, '')

    // 2. Failing SSH test returns ssh-test error and does NOT persist
    const failedTest = await worker.request('workspace.saveSshMapping', {
      hostKey: 'mac-mini',
      alias: 'mac-mini'
    })
    assert.equal(failedTest.ok, false)
    if (!failedTest.ok) {
      assert.equal(failedTest.stage, 'ssh-test')
      assert.match(failedTest.error, /Connection refused/)
    }
    assert.equal(host.data().settings.remoteHostSshMap, '')

    // 3. skipTest: true saves directly and activates workspace
    const skippedRes = await worker.request('workspace.saveSshMapping', {
      hostKey: 'mac-mini',
      alias: 'mac-mini',
      skipTest: true
    })
    assert.equal(skippedRes.ok, true)
    assert.equal(host.data().settings.remoteHostSshMap, 'mac-mini=mac-mini')
    if (skippedRes.ok) {
      assert.equal(skippedRes.state.status, 'active')
      if (skippedRes.state.status === 'active') {
        assert.deepEqual(skippedRes.state.transport, { kind: 'ssh', alias: 'mac-mini' })
      }
    }

    // 4. removeSshMapping removes key and reverts to unmapped-remote
    const removed = await worker.request('workspace.removeSshMapping', { hostKey: 'mac-mini' })
    assert.equal(removed.ok, true)
    assert.equal(removed.state.status, 'unmapped-remote')
    assert.equal(host.data().settings.remoteHostSshMap, '')

    // 5. Passing SSH test saves cleanly and activates SSH transport
    sshTestShouldSucceed = true
    const bound = await worker.request('workspace.saveSshMapping', {
      hostKey: 'mac-mini',
      alias: 'mac-mini'
    })
    assert.equal(bound.ok, true)
    if (bound.ok && bound.state.status === 'active') {
      assert.deepEqual(bound.state.transport, { kind: 'ssh', alias: 'mac-mini' })
    }
    assert.equal(host.data().settings.remoteHostSshMap, 'mac-mini=mac-mini')

    // 6. getQuickSettings and updateQuickSettings persist via settings:own
    const qs1 = await worker.request('workspace.getQuickSettings')
    assertStrictJsonValue(qs1, 'getQuickSettings(ssh)')
    assert.deepEqual(qs1.sshMappings, [{ key: 'mac-mini', alias: 'mac-mini' }])
    assert.deepEqual(qs1.detectedSshAliases, ['mac-mini', 'gpu-server'])
    assert.equal(qs1.defaultGroupMode, 'time')
    assert.equal(qs1.maxSessionsToScan, 15)
    assert.equal(qs1.showMissingFiles, false)

    // Remote SSH listMentions searches local paired environment (--environment mac-mini) and passes preDiscoveredHits over stdin JSON
    const remoteMentions = await worker.request('workspace.listMentions', {
      workspaceId: pairedContext.workspaceId,
      refresh: true
    })
    assertStrictJsonValue(remoteMentions, 'listMentions(remote-paired)')
    assert.equal(remoteMentions.scannedSessions, 1)
    assert.equal(remoteMentions.files.length, 4)
    const remoteByPath = new Map(remoteMentions.files.map((f) => [f.path, f]))
    assert.equal(remoteByPath.get('/Users/alice/.orca/bots/research-bot/SOUL.md')?.canOpenInOrcaEditor, true)
    assert.equal(remoteByPath.get('/Users/alice/dev/demo-app/src/main.ts')?.canOpenInOrcaEditor, true)
    assert.equal(remoteByPath.get('/tmp/unregistered-remote.txt')?.canOpenInOrcaEditor, false)
    assert.ok(
      pairedSearchCalls.some(
        (args) => args.includes('--environment') && args[args.indexOf('--environment') + 1] === 'mac-mini'
      ),
      'Expected local orca search with --environment mac-mini'
    )
    assert.ok(capturedRemoteStdin && Array.isArray(capturedRemoteStdin.preDiscoveredHits))
    assert.equal((capturedRemoteStdin.preDiscoveredHits as Array<{ sessionId: string }>)[0]?.sessionId, 'remote-agy-42')

    // Paired remote workspace openInEditor passes --environment mac-mini + --focus + --line!
    const remoteOpenEditor = await worker.request('workspace.openInEditor', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/.orca/bots/research-bot/SOUL.md',
      lineStart: 12,
      fallbackToExternal: true
    })
    assertStrictJsonValue(remoteOpenEditor, 'openInEditor(remote-active)')
    assert.deepEqual(remoteOpenEditor, {
      opened: true,
      mode: 'orca-editor',
      workspaceName: 'Project | Research Bot'
    })
    assert.deepEqual(pairedFileOpenCalls[0], [
      'file',
      'open',
      '--environment',
      'mac-mini',
      '--path',
      'SOUL.md',
      '--worktree',
      pairedContext.workspaceId,
      '--line',
      '12',
      '--focus',
      '--json'
    ])

    // Cross-workspace paired remote file opens in sibling mac-mini worktree!
    const remoteOpenSibling = await worker.request('workspace.openInEditor', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/dev/demo-app/src/main.ts',
      fallbackToExternal: true
    })
    assertStrictJsonValue(remoteOpenSibling, 'openInEditor(remote-sibling)')
    assert.deepEqual(remoteOpenSibling, {
      opened: true,
      mode: 'orca-editor',
      workspaceName: 'demo-app'
    })
    assert.deepEqual(pairedFileOpenCalls[1], [
      'file',
      'open',
      '--environment',
      'mac-mini',
      '--path',
      'src/main.ts',
      '--worktree',
      'repo-mini::/Users/alice/dev/demo-app',
      '--focus',
      '--json'
    ])

    // Remote file outside all registered mac-mini workspaces with fallbackToExternal: false returns clear reason without fetching
    const remoteOpenOutsideNoFallback = await worker.request('workspace.openInEditor', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/tmp/unregistered-remote.txt',
      fallbackToExternal: false
    })
    assertStrictJsonValue(remoteOpenOutsideNoFallback, 'openInEditor(remote-outside-no-fallback)')
    assert.equal(remoteOpenOutsideNoFallback.opened, false)
    assert.equal(readPreviewCalls.length, 0)

    // Remote file outside all registered mac-mini workspaces with fallbackToExternal: true fetches read-only temp copy & opens externally!
    const remoteOpenOutsideFallback = await worker.request('workspace.openInEditor', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/tmp/unregistered-remote.txt',
      fallbackToExternal: true
    })
    assertStrictJsonValue(remoteOpenOutsideFallback, 'openInEditor(remote-outside-fallback)')
    assert.deepEqual(remoteOpenOutsideFallback, {
      opened: true,
      mode: 'remote-temp-external',
      fallbackFromOrca: true
    })
    assert.equal(readPreviewCalls[0], '/tmp/unregistered-remote.txt')
    assert.equal(remoteExternalOpenCalls.length, 1)
    assert.equal(remoteExternalOpenCalls[0].file, 'open')
    const writtenTempPath = remoteExternalOpenCalls[0].args[1]
    assert.ok(writtenTempPath.includes('orca-workspace-preview'))
    assert.ok(writtenTempPath.endsWith('-unregistered-remote.txt'))
    const tempStat = await fs.stat(writtenTempPath)
    assert.equal(tempStat.mode & 0o777, 0o444)
    assert.equal(await fs.readFile(writtenTempPath, 'utf8'), 'Remote temp preview content\n')

    // Direct openExternally on remote SSH file fetches read-only 0o444 temp copy and opens via execFile('open', ['--', tempPath])
    const remoteOpenExt = await worker.request('workspace.openExternally', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/.orca/bots/research-bot/SOUL.md'
    })
    assertStrictJsonValue(remoteOpenExt, 'openExternally(remote-safe)')
    assert.deepEqual(remoteOpenExt, { opened: true, mode: 'remote-temp-external' })
    assert.equal(remoteExternalOpenCalls.length, 2)
    const soulTempPath = remoteExternalOpenCalls[1].args[1]
    assert.ok(soulTempPath.endsWith('-SOUL.md'))
    assert.equal((await fs.stat(soulTempPath)).mode & 0o777, 0o444)
    assert.equal(await fs.readFile(soulTempPath, 'utf8'), '# Remote Soul\n')

    // Direct openExternally with revealOnly: true on remote SSH file fetches read-only 0o444 copy and reveals in Finder (`open -R -- <tempPath>`)!
    const remoteRevealExt = await worker.request('workspace.openExternally', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/.orca/bots/research-bot/SOUL.md',
      revealOnly: true
    })
    assertStrictJsonValue(remoteRevealExt, 'openExternally(remote-reveal)')
    assert.deepEqual(remoteRevealExt, { opened: true, mode: 'remote-temp-revealed' })
    assert.equal(remoteExternalOpenCalls.length, 3)
    assert.equal(remoteExternalOpenCalls[2].file, 'open')
    assert.equal(remoteExternalOpenCalls[2].args[0], '-R')
    assert.equal(remoteExternalOpenCalls[2].args[1], '--')
    assert.ok(remoteExternalOpenCalls[2].args[2].endsWith('-SOUL.md'))

    // Guarded remote script (.sh) is blocked on openExternally (both normal & revealOnly) without downloading or calling open!
    const remoteOpenScript = await worker.request('workspace.openExternally', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/.orca/bots/research-bot/deploy.sh'
    })
    assertStrictJsonValue(remoteOpenScript, 'openExternally(remote-script-blocked)')
    assert.equal(remoteOpenScript.opened, false)
    const remoteRevealScript = await worker.request('workspace.openExternally', {
      workspaceId: pairedContext.workspaceId,
      filePath: '/Users/alice/.orca/bots/research-bot/deploy.sh',
      revealOnly: true
    })
    assertStrictJsonValue(remoteRevealScript, 'openExternally(remote-script-reveal-blocked)')
    assert.equal(remoteRevealScript.opened, false)
    assert.equal(remoteExternalOpenCalls.length, 3)

    // Sensitive remote file (.env / ~/.ssh/config) is rejected with not_permitted!
    await assert.rejects(
      () =>
        worker.request('workspace.openExternally', {
          workspaceId: pairedContext.workspaceId,
          filePath: '/Users/alice/.ssh/config'
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )

    const updatedQs = await worker.request('workspace.updateQuickSettings', {
      defaultGroupMode: 'topic',
      maxSessionsToScan: 25
    })
    assertStrictJsonValue(updatedQs, 'updateQuickSettings')
    assert.equal(updatedQs.settings.defaultGroupMode, 'topic')
    assert.equal(updatedQs.settings.maxSessionsToScan, 25)
    assert.equal(updatedQs.state.defaultGroupMode, 'topic')
    assert.equal(host.data().settings.defaultGroupMode, 'topic')
    assert.equal(host.data().settings.maxSessionsToScan, 25)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('workspace.autoDetectSshAlias handles unique match (auto-binds), ambiguous matches, and 0 matches cleanly', async () => {
    const pairedContext = {
      workspaceId: 'folder:11111111-2222-3333-4444-555555555555',
      branch: '',
      displayName: 'Project | Research Bot',
      terminals: []
    }
    const remotePath = '/Users/alice/.orca/bots/research-bot'

    const fakePairedResolver = {
      async resolve(workspaceId: string) {
        if (workspaceId !== pairedContext.workspaceId) {
          return null
        }
        return {
          id: pairedContext.workspaceId,
          kind: 'folder' as const,
          name: 'Project | Research Bot',
          project: 'Bots',
          path: remotePath,
          branch: null,
          hostId: 'runtime:env-mac-mini',
          runtimeHostId: 'runtime:rt-mac-mini',
          environmentName: 'mac-mini'
        }
      },
      async listEnvironmentWorkspaces() {
        return []
      },
      clearCache() {}
    }

    let matchingAliases = new Set<string>(['192.0.2.20'])
    let reachableAliases = new Set<string>(['dev-box', '192.0.2.20'])

    const fakeProbeExec: SshExecFileFn = (file, args, _options, callback) => {
      assert.equal(file, 'ssh')
      const alias = args[6]
      const proc = new EventEmitter() as ChildProcess
      const stdin = new PassThrough()
      const chunks: Buffer[] = []
      stdin.on('data', (c: Buffer) => chunks.push(c))
      stdin.on('end', () => {
        const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { rootPath: string }
        assert.equal(req.rootPath, remotePath)
        if (!reachableAliases.has(alias)) {
          callback(new Error('timeout'), '', 'Connection timed out')
          return
        }
        callback(null, JSON.stringify({ ok: true, exists: matchingAliases.has(alias) }), '')
      })
      ;(proc as unknown as { stdin: PassThrough }).stdin = stdin
      return proc
    }

    const host = mockHost({
      settings: {
        remoteHostSshMap: ''
      },
      results: {
        'workspace.readContext': () => pairedContext,
        'workspace.list': () => ({ workspaces: [], truncated: false })
      }
    })

    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = main.activateWithDeps(orca, {
            pairedResolver: fakePairedResolver,
            sshExecFile: fakeProbeExec,
            discoverAliases: async () => ['192.0.2.10', 'dev-box', '192.0.2.20']
          })
        },
        deactivate: () => {
          cleanup?.()
          cleanup = null
        }
      },
      { host }
    )

    // No real alias named mac-mini -> recommendedSshAlias must be null, named alias ranked first
    const unmapped = await worker.request('workspace.getState', { refresh: true })
    assert.equal(unmapped.status, 'unmapped-remote')
    if (unmapped.status === 'unmapped-remote') {
      assert.equal(unmapped.recommendedSshAlias, null)
      assert.deepEqual(unmapped.detectedSshAliases, ['dev-box', '192.0.2.10', '192.0.2.20'])
    }

    // 1. Ambiguous matches (>1 host has directory) -> does NOT persist
    matchingAliases = new Set(['dev-box', '192.0.2.20'])
    const ambig = await worker.request('workspace.autoDetectSshAlias', {
      workspaceId: pairedContext.workspaceId
    })
    assert.equal(ambig.ok, false)
    if (!ambig.ok && ambig.stage === 'ambiguous') {
      assert.deepEqual(ambig.matches, ['dev-box', '192.0.2.20'])
    }
    assert.equal(host.data().settings.remoteHostSshMap, '')

    // 2. Zero matches -> not-found, reports testedCount & reachableCount, does NOT persist
    matchingAliases = new Set()
    const none = await worker.request('workspace.autoDetectSshAlias', {
      workspaceId: pairedContext.workspaceId
    })
    assert.equal(none.ok, false)
    if (!none.ok) {
      assert.equal(none.stage, 'not-found')
      assert.equal(none.testedCount, 3)
      assert.equal(none.reachableCount, 2)
    }
    assert.equal(host.data().settings.remoteHostSshMap, '')

    // 3. Unique match -> auto-saves via settings.set and immediately transitions to active!
    matchingAliases = new Set(['192.0.2.20'])
    const found = await worker.request('workspace.autoDetectSshAlias', {
      workspaceId: pairedContext.workspaceId
    })
    assert.equal(found.ok, true)
    if (found.ok) {
      assert.equal(found.hostKey, 'mac-mini')
      assert.equal(found.matchedAlias, '192.0.2.20')
      assert.equal(found.state.status, 'active')
      if (found.state.status === 'active') {
        assert.deepEqual(found.state.transport, { kind: 'ssh', alias: '192.0.2.20' })
      }
    }
    assert.equal(host.data().settings.remoteHostSshMap, 'mac-mini=192.0.2.20')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('workspace.copyText pipes exact UTF-8 text to pbcopy via execFile without shell and validates input strictly', async () => {
    const darwinCalls: Array<{ file: string; args: readonly string[]; stdinText: string }> = []
    const fakeDarwinClipboardExec: main.ClipboardExecFileFn = (file, args, _options, callback) => {
      const stdin = new PassThrough()
      const chunks: Buffer[] = []
      stdin.on('data', (c: Buffer) => chunks.push(c))
      stdin.on('end', () => {
        darwinCalls.push({
          file,
          args: [...args],
          stdinText: Buffer.concat(chunks).toString('utf8')
        })
        callback(null, '', '')
      })
      return { stdin }
    }

    const host = mockHost({
      settings: {},
      results: {
        'workspace.readContext': () => ({
          workspaceId: '',
          branch: '',
          displayName: '',
          terminals: []
        }),
        'workspace.list': () => ({ workspaces: [], truncated: false })
      }
    })

    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = main.activateWithDeps(orca, {
            platform: 'darwin',
            clipboardExecFile: fakeDarwinClipboardExec
          })
        },
        deactivate: () => {
          cleanup?.()
          cleanup = null
        }
      },
      { host }
    )

    const samplePath = '/Users/alice/Library/Application Support/orca/中文 路径/sample-done.md'
    const res = await worker.request('workspace.copyText', { text: samplePath })
    assertStrictJsonValue(res, 'copyText(darwin)')
    assert.deepEqual(res, { ok: true })
    assert.equal(darwinCalls.length, 1)
    assert.equal(darwinCalls[0].file, 'pbcopy')
    assert.deepEqual(darwinCalls[0].args, [])
    assert.equal(darwinCalls[0].stdinText, samplePath)

    // Validation: empty string, >8192 chars, and NUL bytes rejected without invoking pbcopy
    await assert.rejects(
      () => worker.request('workspace.copyText', { text: '' }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'invalid_params')
    )
    await assert.rejects(
      () => worker.request('workspace.copyText', { text: 'a'.repeat(8193) }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'invalid_params')
    )
    await assert.rejects(
      () => worker.request('workspace.copyText', { text: '/tmp/bad\0path' }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'invalid_params')
    )
    assert.equal(darwinCalls.length, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // Linux fallback: wl-copy unavailable -> falls back to xclip -selection clipboard
    const linuxCalls: Array<{ file: string; args: readonly string[]; stdinText: string }> = []
    const fakeLinuxClipboardExec: main.ClipboardExecFileFn = (file, args, _options, callback) => {
      const stdin = new PassThrough()
      const chunks: Buffer[] = []
      stdin.on('data', (c: Buffer) => chunks.push(c))
      stdin.on('end', () => {
        const stdinText = Buffer.concat(chunks).toString('utf8')
        linuxCalls.push({ file, args: [...args], stdinText })
        if (file === 'wl-copy') {
          callback(new Error('ENOENT'), '', 'wl-copy not found')
          return
        }
        callback(null, '', '')
      })
      return { stdin }
    }

    let linuxCleanup: (() => void) | null = null
    const linuxWorker = await mountWorker(
      {
        default: (orca) => {
          linuxCleanup = main.activateWithDeps(orca, {
            platform: 'linux',
            clipboardExecFile: fakeLinuxClipboardExec
          })
        },
        deactivate: () => {
          linuxCleanup?.()
          linuxCleanup = null
        }
      },
      { host }
    )

    const linuxRes = await linuxWorker.request('workspace.copyText', { text: '/home/dev/notes.md' })
    assertStrictJsonValue(linuxRes, 'copyText(linux)')
    assert.deepEqual(linuxRes, { ok: true })
    assert.equal(linuxCalls.length, 2)
    assert.deepEqual(linuxCalls[0], { file: 'wl-copy', args: [], stdinText: '/home/dev/notes.md' })
    assert.deepEqual(linuxCalls[1], {
      file: 'xclip',
      args: ['-selection', 'clipboard'],
      stdinText: '/home/dev/notes.md'
    })
    assert.deepEqual(linuxWorker.refusals, [])
    await linuxWorker.deactivate()
  })

  test('workspace.openUrl validates http/https strictly via execFile without shell and URL mentions stay visible when showMissingFiles is false', async () => {
    const base = await makeTempBase('orca-url-worker-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'repo')
    await fs.mkdir(wsDir, { recursive: true })
    const transcriptPath = path.join(realBase, 'url-chat.jsonl')
    await fs.writeFile(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T01:00:00Z',
        content: `Check [Orca Docs](https://docs.orca.dev/plugins) and deleted ${path.join(wsDir, 'gone.md')}`
      }),
      'utf8'
    )

    const openCalls: Array<{ file: string; args: readonly string[] }> = []
    const fakeExternalExec: main.ExternalOpenExecFileFn = (file, args, _options, callback) => {
      openCalls.push({ file, args: [...args] })
      callback(null, '', '')
    }
    const fakeCliExec: CliExecFileFn = (_file, _args, _options, callback) => {
      callback(
        null,
        JSON.stringify({
          ok: true,
          result: {
            hits: [
              {
                agent: 'antigravity',
                sessionId: 'url-sess',
                title: 'URL Chat',
                cwd: wsDir,
                updatedAt: '2026-12-19T01:00:00Z',
                source: { presence: 'present', filePath: transcriptPath }
              }
            ]
          }
        }),
        ''
      )
    }

    const host = mockHost({
      settings: { showMissingFiles: false },
      results: {
        'workspace.readContext': () => ({
          workspaceId: 'ws-url',
          branch: 'main',
          displayName: 'url-repo',
          terminals: []
        }),
        'workspace.list': () => ({
          workspaces: [
            {
              id: 'ws-url',
              kind: 'worktree',
              name: 'url-repo',
              project: 'url-repo',
              path: wsDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        })
      }
    })

    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = main.activateWithDeps(orca, {
            cliExecFile: fakeCliExec,
            externalOpenExecFile: fakeExternalExec,
            platform: 'darwin',
            homeDir: realBase,
            createMultiWatcher: () => ({ dispose() {} })
          })
        },
        deactivate: () => {
          cleanup?.()
          cleanup = null
        }
      },
      { host }
    )

    const listed = await worker.request('workspace.listMentions', { workspaceId: 'ws-url' })
    assertStrictJsonValue(listed, 'listMentions(url-with-hide-missing)')
    assert.equal(listed.hiddenMissingCount, 1) // gone.md hidden
    assert.equal(listed.files.length, 1) // URL entry remains visible!
    assert.equal(listed.files[0].entryKind, 'url')
    assert.equal(listed.files[0].category, 'url')
    assert.equal(listed.files[0].exists, true)
    assert.equal(listed.files[0].path, 'https://docs.orca.dev/plugins')
    assert.equal(listed.files[0].name, 'Orca Docs')

    // Valid https URL opens via execFile('open', [safeUrl])
    const okRes = await worker.request('workspace.openUrl', {
      url: 'https://docs.orca.dev/plugins?q=a;whoami$(id)'
    })
    assertStrictJsonValue(okRes, 'openUrl(valid)')
    assert.deepEqual(okRes, { ok: true })
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0].file, 'open')
    assert.deepEqual(openCalls[0].args, ['https://docs.orca.dev/plugins?q=a;whoami$(id)'])

    // Invalid URLs rejected cleanly without ever invoking execFile
    const badUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@evil.example.org/path',
      '-a Safari https://docs.orca.dev',
      'https://docs.orca.dev/\nnewline',
      'https://docs.orca.dev/\0nul',
      'orca://open/workspace',
      ''
    ]
    for (const bad of badUrls) {
      const res = await worker.request('workspace.openUrl', { url: bad })
      assertStrictJsonValue(res, `openUrl(bad:${bad})`)
      assert.equal(res.ok, false, `Expected rejection for "${bad}"`)
    }
    assert.equal(openCalls.length, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // Verify linux platform invokes xdg-open
    const linuxOpenCalls: Array<{ file: string; args: readonly string[] }> = []
    let linuxCleanup: (() => void) | null = null
    const linuxWorker = await mountWorker(
      {
        default: (orca) => {
          linuxCleanup = main.activateWithDeps(orca, {
            externalOpenExecFile: (file, args, _o, cb) => {
              linuxOpenCalls.push({ file, args: [...args] })
              cb(null, '', '')
            },
            platform: 'linux',
            homeDir: realBase,
            createMultiWatcher: () => ({ dispose() {} })
          })
        },
        deactivate: () => {
          linuxCleanup?.()
          linuxCleanup = null
        }
      },
      { host }
    )
    const linuxRes = await linuxWorker.request('workspace.openUrl', { url: 'http://localhost:8080/status' })
    assertStrictJsonValue(linuxRes, 'openUrl(linux)')
    assert.deepEqual(linuxRes, { ok: true })
    assert.deepEqual(linuxOpenCalls, [{ file: 'xdg-open', args: ['http://localhost:8080/status'] }])
    assert.deepEqual(linuxWorker.refusals, [])
    await linuxWorker.deactivate()
  })
})
