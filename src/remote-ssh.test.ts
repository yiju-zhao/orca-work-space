import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, assert, describe, test } from 'orca/testing'
import {
  REMOTE_PROBE_JS,
  REMOTE_RUNNER_JS,
  STATIC_PROBE_COMMAND,
  STATIC_REMOTE_COMMAND,
  buildSshArgs,
  buildSshProbeArgs,
  buildSshTestArgs,
  createRemoteWorkspaceNote,
  discoverRemoteMentions,
  probeRemoteWorkspacePath,
  readRemotePreviewBytes,
  runRemoteSshOp,
  testRemoteSshAlias,
  type SshExecFileFn
} from './remote-ssh'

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

function createLocalNodeSshHarness(recordedCalls: Array<{ file: string; args: readonly string[] }>): SshExecFileFn {
  return (file, args, options, callback) => {
    recordedCalls.push({ file, args })
    return execFile(process.execPath, ['-e', REMOTE_RUNNER_JS], options, callback)
  }
}

describe('SSH transport argument safety', () => {
  test('rejects invalid and option-injecting SSH aliases', () => {
    const badAliases = [
      '-oProxyCommand=touch /tmp/pwn',
      '--version',
      'mac mini',
      'mac-mini;rm -rf /',
      'mac-mini$(id)',
      'mac-mini`id`',
      'mac-mini|cat',
      ''
    ]
    for (const alias of badAliases) {
      assert.throws(() => buildSshArgs(alias), `Expected rejection for alias "${alias}"`)
    }
  })

  test('passes fixed flags and static remote command with zero dynamic parameters in argv', async () => {
    assert.equal(REMOTE_RUNNER_JS.includes("'"), false)

    let capturedFile = ''
    let capturedArgs: readonly string[] = []
    let capturedStdin = ''

    const fakeExec: SshExecFileFn = (file, args, _options, callback) => {
      capturedFile = file
      capturedArgs = args
      const proc = new EventEmitter() as ChildProcess
      const stdin = new PassThrough()
      const chunks: Buffer[] = []
      stdin.on('data', (c: Buffer) => chunks.push(c))
      stdin.on('end', () => {
        capturedStdin = Buffer.concat(chunks).toString('utf8')
        callback(null, JSON.stringify({ ok: true, data: { files: [], sessions: [], scannedSessions: 0, truncated: false } }), '')
      })
      ;(proc as unknown as { stdin: PassThrough }).stdin = stdin
      return proc
    }

    const trickyFile = '/Users/mini/notes/$(touch pwn) `uname` \'test\'.md'

    await runRemoteSshOp(
      'mac-mini',
      { op: 'readPreviewBytes', filePath: trickyFile },
      fakeExec
    )

    assert.equal(capturedFile, 'ssh')
    assert.deepEqual(capturedArgs, [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-T',
      '--',
      'mac-mini',
      STATIC_REMOTE_COMMAND
    ])

    const joinedArgv = capturedArgs.join(' ')
    assert.equal(joinedArgv.includes('whoami'), false)
    assert.equal(joinedArgv.includes('touch pwn'), false)
    assert.equal(joinedArgv.includes(trickyFile), false)

    const parsedStdin = JSON.parse(capturedStdin)
    assert.equal(parsedStdin.op, 'readPreviewBytes')
    assert.equal(parsedStdin.filePath, trickyFile)
  })

  test('testRemoteSshAlias validates alias and uses fixed execFile ssh args', async () => {
    assert.throws(() => buildSshTestArgs('-oProxyCommand=id'))
    assert.throws(() => buildSshTestArgs('mac mini'))
    assert.throws(() => buildSshTestArgs('host;whoami'))

    const invalidRes = await testRemoteSshAlias('-oProxyCommand=id')
    assert.equal(invalidRes.ok, false)

    let capturedFile = ''
    let capturedArgs: readonly string[] = []
    const okExec: SshExecFileFn = (file, args, _options, callback) => {
      capturedFile = file
      capturedArgs = args
      const proc = new EventEmitter() as ChildProcess
      ;(proc as unknown as { stdin: PassThrough }).stdin = new PassThrough()
      callback(null, '', '')
      return proc
    }
    const okRes = await testRemoteSshAlias('mac-mini', okExec)
    assert.deepEqual(okRes, { ok: true })
    assert.equal(capturedFile, 'ssh')
    assert.deepEqual(capturedArgs, [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=6',
      '-T',
      '--',
      'mac-mini',
      'true'
    ])

    const failExec: SshExecFileFn = (_file, _args, _options, callback) => {
      const proc = new EventEmitter() as ChildProcess
      ;(proc as unknown as { stdin: PassThrough }).stdin = new PassThrough()
      callback(new Error('exit 255'), '', 'Permission denied (publickey).\n')
      return proc
    }
    const failRes = await testRemoteSshAlias('mac-mini', failExec)
    assert.equal(failRes.ok, false)
    if (!failRes.ok) {
      assert.match(failRes.error, /Permission denied/)
    }
  })

  test('probeRemoteWorkspacePath uses fixed execFile ssh args with rootPath in stdin JSON and verifies real directory', async () => {
    assert.equal(REMOTE_PROBE_JS.includes("'"), false)
    assert.throws(() => buildSshProbeArgs('-oProxyCommand=evil'))

    const existingDir = await makeTempDir('ws-probe-dir-')
    const missingDir = path.join(existingDir, 'does-not-exist')
    const capturedCalls: Array<{ file: string; args: readonly string[] }> = []

    const probeHarness: SshExecFileFn = (file, args, options, callback) => {
      capturedCalls.push({ file, args })
      return execFile(process.execPath, ['-e', REMOTE_PROBE_JS], options, callback)
    }

    const hit = await probeRemoteWorkspacePath('192.0.2.10', existingDir, probeHarness)
    assert.deepEqual(hit, { reachable: true, exists: true })
    assert.equal(capturedCalls[0].file, 'ssh')
    assert.deepEqual(capturedCalls[0].args, [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=4',
      '-T',
      '--',
      '192.0.2.10',
      STATIC_PROBE_COMMAND
    ])
    assert.equal(capturedCalls[0].args.join(' ').includes(existingDir), false)

    const miss = await probeRemoteWorkspacePath('192.0.2.10', missingDir, probeHarness)
    assert.deepEqual(miss, { reachable: true, exists: false })
  })
})

describe('remote runner end-to-end on real temp directory', () => {
  test('readPreviewBytes fetches safe files, creates notes safely, and blocks secrets, symlinks, and guarded scripts', async () => {
    const wsRoot = await makeTempDir('ws-remote-root-')
    const outside = await makeTempDir('ws-remote-outside-')
    const realWs = await fs.realpath(wsRoot)
    const realOutside = await fs.realpath(outside)

    const wsNote = path.join(realWs, 'NOTES.md')
    const outsideDoc = path.join(realOutside, 'report.pdf')
    const envSecret = path.join(realWs, '.env')
    const scriptFile = path.join(realWs, 'deploy.sh')
    const symlinkDir = path.join(realWs, 'escape-dir')

    await fs.writeFile(wsNote, '# Remote Notes\n', 'utf8')
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
    await fs.writeFile(outsideDoc, pdfBytes)
    await fs.writeFile(envSecret, 'SECRET=123\n', 'utf8')
    await fs.writeFile(scriptFile, '#!/bin/sh\necho hi\n', 'utf8')
    await fs.symlink(realOutside, symlinkDir)

    const calls: Array<{ file: string; args: readonly string[] }> = []
    const harness = createLocalNodeSshHarness(calls)

    // Safe text file preview fetch
    const textPreview = await readRemotePreviewBytes('mac-mini', wsNote, harness)
    assert.equal(textPreview.filePath, wsNote)
    assert.equal(textPreview.name, 'NOTES.md')
    assert.equal(textPreview.bytes.toString('utf8'), '# Remote Notes\n')

    // Safe binary file outside workspace still fetchable for read-only preview
    const pdfPreview = await readRemotePreviewBytes('mac-mini', outsideDoc, harness)
    assert.equal(pdfPreview.name, 'report.pdf')
    assert.equal(pdfPreview.bytes.equals(pdfBytes), true)

    // Sensitive .env file rejected on readPreviewBytes
    await assert.rejects(
      () => readRemotePreviewBytes('mac-mini', envSecret, harness),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )

    // Guarded executable/script (.sh) rejected on readPreviewBytes
    await assert.rejects(
      () => readRemotePreviewBytes('mac-mini', scriptFile, harness),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )

    // Create note inside remote workspace & block duplicates + symlink escapes
    const noteRes = await createRemoteWorkspaceNote(
      'mac-mini',
      realWs,
      { workspaceId: 'ws-remote', relPath: 'notes/remote-note.md', content: '# New Note\n' },
      harness
    )
    assert.equal(noteRes.ok, true)

    const dupNote = await createRemoteWorkspaceNote(
      'mac-mini',
      realWs,
      { workspaceId: 'ws-remote', relPath: 'notes/remote-note.md', content: '# Dup\n' },
      harness
    )
    assert.equal(dupNote.ok, false)

    await assert.rejects(
      () =>
        createRemoteWorkspaceNote(
          'mac-mini',
          realWs,
          { workspaceId: 'ws-remote', relPath: 'escape-dir/pwn.md', content: 'nope' },
          harness
        ),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'not_permitted')
    )
  })

  test('remote discoverMentions handles CJK boundaries, quoted space paths, file:// custom ext, write tool_calls, and returns strict JSON', async () => {
    const base = await makeTempDir('ws-remote-discover-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'ws')
    const spacedDir = path.join(realBase, 'My Folder')
    const binDir = path.join(realBase, 'bin')
    await fs.mkdir(wsDir, { recursive: true })
    await fs.mkdir(spacedDir, { recursive: true })
    await fs.mkdir(binDir, { recursive: true })

    const cjkFile = path.join(wsDir, 'notes-cjk.md')
    const drawioFile = path.join(wsDir, 'arch.drawio')
    const spacedFile = path.join(spacedDir, 'screen shot.png')
    const writtenFile = path.join(wsDir, 'written-by-tool.md')
    await fs.writeFile(cjkFile, '# CJK\n', 'utf8')
    await fs.writeFile(drawioFile, '<mxfile/>', 'utf8')
    await fs.writeFile(spacedFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await fs.writeFile(writtenFile, '# Tool\n', 'utf8')

    const transcriptPath = path.join(realBase, 'session.jsonl')
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-18T02:00:00Z',
          content: `请看（${cjkFile}），还有 "${spacedFile}" 与 [架构](file://${drawioFile})`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T02:01:00Z',
          content: '',
          tool_calls: [
            { name: 'read_file', args: { Path: JSON.stringify(path.join(wsDir, 'ignored-read.ts')) } },
            { name: 'write_file', args: { Path: JSON.stringify(writtenFile) } }
          ]
        })
      ].join('\n'),
      'utf8'
    )

    // Minimal fake `orca` script returning our fixture transcript
    const fakeOrcaBin = path.join(binDir, 'orca')
    const searchPayload = JSON.stringify({
      ok: true,
      result: {
        hits: [
          {
            agent: 'antigravity',
            sessionId: 'remote-sess-1',
            title: 'Remote Session',
            cwd: wsDir,
            updatedAt: '2026-12-18T02:01:00Z',
            source: { presence: 'present', filePath: transcriptPath }
          }
        ]
      }
    })
    await fs.writeFile(
      fakeOrcaBin,
      `#!${process.execPath}\nconsole.log(${JSON.stringify(searchPayload)});\n`,
      { mode: 0o755 }
    )

    const harnessWithBin: SshExecFileFn = (_file, _args, options, callback) => {
      return execFile(
        process.execPath,
        ['-e', REMOTE_RUNNER_JS],
        {
          ...options,
          env: { ...process.env, ORCA_CLI_COMMAND: fakeOrcaBin }
        },
        callback
      )
    }

    const res = await discoverRemoteMentions(
      'mac-mini',
      {
        workspaceId: 'ws-remote-1',
        workspaceName: 'ws',
        workspacePath: wsDir,
        workspaceRole: 'folder',
        maxSessions: 10,
        pinnedNotePaths: []
      },
      harnessWithBin
    )

    assert.equal(res.scannedSessions, 1)
    const paths = new Set(res.files.map((f) => f.path))
    assert.ok(paths.has(cjkFile), `Expected ${cjkFile}`)
    assert.ok(paths.has(drawioFile), `Expected ${drawioFile}`)
    assert.ok(paths.has(spacedFile), `Expected ${spacedFile}`)
    assert.ok(paths.has(writtenFile), `Expected ${writtenFile}`)
    assert.equal(paths.has(path.join(wsDir, 'ignored-read.ts')), false)

    // Assert zero explicit undefined properties anywhere in result
    const walk = (v: unknown, loc: string): void => {
      if (v === null || typeof v === 'string' || typeof v === 'boolean') return
      if (typeof v === 'number') {
        assert.ok(Number.isFinite(v), `Non-finite number at ${loc}`)
        return
      }
      if (Array.isArray(v)) {
        v.forEach((item, idx) => walk(item, `${loc}[${idx}]`))
        return
      }
      assert.equal(typeof v, 'object', `Unexpected value ${typeof v} at ${loc}`)
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        assert.notEqual(val, undefined, `Explicit undefined at ${loc}.${k}`)
        walk(val, `${loc}.${k}`)
      }
    }
    walk(res, 'discoverRemoteMentions')
  })

  test('remote discoverMentions resolves Antigravity, Claude, and Codex transcripts from preDiscoveredHits by sessionId and blocks traversal sessionIds', async () => {
    const fakeHome = await makeTempDir('ws-remote-home-')
    const realHome = await fs.realpath(fakeHome)
    const wsDir = path.join(realHome, '.orca', 'bots', 'docs-bot')
    await fs.mkdir(wsDir, { recursive: true })

    const agyDoc = path.join(wsDir, 'spec-design.md')
    const claudeDoc = path.join(wsDir, 'claude-notes.md')
    const codexDoc = path.join(wsDir, 'codex-patch.py')
    const outsideSecret = path.join(realHome, 'outside-secret.jsonl')
    await fs.writeFile(agyDoc, '# Agy\n', 'utf8')
    await fs.writeFile(claudeDoc, '# Claude\n', 'utf8')
    await fs.writeFile(codexDoc, 'print("codex")\n', 'utf8')
    await fs.writeFile(
      outsideSecret,
      JSON.stringify({ type: 'USER_INPUT', content: `Leaked ${path.join(wsDir, 'leaked.md')}` }),
      'utf8'
    )

    // 1. Antigravity transcript_full.jsonl
    const agyLogDir = path.join(
      realHome,
      'Library',
      'Application Support',
      'orca',
      'agy-sessions',
      'a1b2c3d4',
      'brain',
      'agy-sid-1',
      '.system_generated',
      'logs'
    )
    await fs.mkdir(agyLogDir, { recursive: true })
    await fs.writeFile(
      path.join(agyLogDir, 'transcript_full.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T10:00:00Z',
        content: `Updated [spec-design.md](file://${agyDoc})`
      }),
      'utf8'
    )

    // 2. Claude Code transcript
    const claudeDir = path.join(realHome, '.claude', 'projects', '-Users-alice-docs')
    await fs.mkdir(claudeDir, { recursive: true })
    await fs.writeFile(
      path.join(claudeDir, 'claude-sid-2.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-18T11:00:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: `See ${claudeDoc}` }] }
      }),
      'utf8'
    )

    // 3. Codex transcript (depth 3 under ~/.codex/sessions)
    const codexDir = path.join(realHome, '.codex', 'sessions', '2026', '12', '18')
    await fs.mkdir(codexDir, { recursive: true })
    await fs.writeFile(
      path.join(codexDir, 'rollout-2026-12-18-codex-sid-3.jsonl'),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-18T12:00:00Z',
        payload: {
          role: 'assistant',
          content: [{ type: 'output_text', text: `Created ${codexDoc}` }]
        }
      }),
      'utf8'
    )

    const harnessWithFakeHome: SshExecFileFn = (_file, _args, options, callback) => {
      return execFile(
        process.execPath,
        ['-e', REMOTE_RUNNER_JS],
        {
          ...options,
          env: {
            ...process.env,
            HOME: realHome,
            // Point ORCA_CLI_COMMAND to a non-existent binary to prove remote `orca search` is NOT needed!
            ORCA_CLI_COMMAND: path.join(realHome, 'no-such-orca-bin')
          }
        },
        callback
      )
    }

    const res = await discoverRemoteMentions(
      '192.0.2.20',
      {
        workspaceId: 'folder:docs-remote',
        workspaceName: 'Project | Docs Bot',
        workspacePath: wsDir,
        workspaceRole: 'bot',
        maxSessions: 15,
        pinnedNotePaths: [],
        preDiscoveredHits: [
          {
            agent: 'antigravity',
            sessionId: 'agy-sid-1',
            title: 'Agy Session',
            cwd: wsDir,
            updatedAt: '2026-12-18T10:00:00Z'
          },
          {
            agent: 'claude',
            sessionId: 'claude-sid-2',
            title: 'Claude Session',
            cwd: wsDir,
            updatedAt: '2026-12-18T11:00:00Z'
          },
          {
            agent: 'codex',
            sessionId: 'codex-sid-3',
            title: 'Codex Session',
            cwd: wsDir,
            updatedAt: '2026-12-18T12:00:00Z'
          },
          {
            agent: 'claude',
            sessionId: '../../outside-secret',
            title: 'Malicious Traversal',
            cwd: wsDir,
            updatedAt: '2026-12-18T13:00:00Z'
          }
        ]
      },
      harnessWithFakeHome
    )

    assert.equal(res.scannedSessions, 3)
    const found = new Set(res.files.map((f) => f.path))
    assert.ok(found.has(agyDoc), 'Expected Antigravity transcript file')
    assert.ok(found.has(claudeDoc), 'Expected Claude transcript file')
    assert.ok(found.has(codexDoc), 'Expected Codex transcript file')
    assert.equal(found.has(path.join(wsDir, 'leaked.md')), false, 'Traversal sessionId must be blocked')
  })

  test('remote discoverMentions deduplicates mentions by sessionId while preserving total mentionCount', async () => {
    const base = await makeTempDir('ws-remote-dedup-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'ws')
    await fs.mkdir(wsDir, { recursive: true })

    const sharedDoc = path.join(wsDir, 'MEMORY.md')
    await fs.writeFile(sharedDoc, '# Memory\n', 'utf8')

    const sessionAPath = path.join(realBase, 'home.jsonl')
    await fs.writeFile(
      sessionAPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T08:00:00Z',
        content: `Home referenced ${sharedDoc}`
      }),
      'utf8'
    )

    const sessionBPath = path.join(realBase, 'tidy.jsonl')
    await fs.writeFile(
      sessionBPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:00:00Z',
          content: `Tidy 1 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:10:00Z',
          content: `Tidy 2 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:20:00Z',
          content: `Tidy 3 ${sharedDoc}`
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T09:30:00Z',
          content: `Tidy 4 ${sharedDoc}`
        })
      ].join('\n'),
      'utf8'
    )

    const harness: SshExecFileFn = (_file, _args, options, callback) =>
      execFile(process.execPath, ['-e', REMOTE_RUNNER_JS], options, callback)

    const res = await discoverRemoteMentions(
      'mac-mini',
      {
        workspaceId: 'ws-remote-dedup',
        workspaceName: 'ws',
        workspacePath: wsDir,
        workspaceRole: 'bot',
        maxSessions: 15,
        pinnedNotePaths: [],
        preDiscoveredHits: [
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
      },
      harness
    )

    assert.equal(res.scannedSessions, 2)
    assert.equal(res.files.length, 1)
    const entry = res.files[0]
    assert.equal(entry.path, sharedDoc)
    assert.equal(entry.mentionCount, 5)
    assert.equal(entry.mentions.length, 2)
    assert.equal(entry.mentions[0].sessionId, 'sess-tidy')
    assert.equal(entry.mentions[0].timestamp, '2026-12-18T09:30:00Z')
    assert.equal(entry.mentions[1].sessionId, 'sess-home')
    assert.equal(entry.mentions[1].timestamp, '2026-12-18T08:00:00Z')
  })

  test('remote discoverMentions prioritizes existing files ahead of missing paths when capped', async () => {
    const base = await makeTempDir('ws-remote-cap-priority-')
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

    const harness: SshExecFileFn = (_file, _args, options, callback) =>
      execFile(process.execPath, ['-e', REMOTE_RUNNER_JS], options, callback)

    const res = await discoverRemoteMentions(
      'mac-mini',
      {
        workspaceId: 'ws-remote-cap',
        workspaceName: 'ws',
        workspacePath: wsDir,
        workspaceRole: 'folder',
        maxSessions: 15,
        maxFiles: 2,
        pinnedNotePaths: [],
        preDiscoveredHits: [
          {
            agent: 'antigravity',
            sessionId: 'sess-remote-cap',
            title: 'Cap Test',
            cwd: wsDir,
            updatedAt: '2026-12-18T12:00:00Z',
            source: { presence: 'present', filePath: sessionPath }
          }
        ]
      },
      harness
    )

    assert.equal(res.truncated, true)
    assert.equal(res.files.length, 2)
    assert.equal(res.files.every((f) => f.exists), true)
    const returnedPaths = new Set(res.files.map((f) => f.path))
    assert.ok(returnedPaths.has(existingA))
    assert.ok(returnedPaths.has(existingB))
  })

  test('remote discoverMentions extracts, normalizes, deduplicates URLs with full parity and skips fenced code/noise', async () => {
    const base = await makeTempDir('ws-remote-urls-')
    const realBase = await fs.realpath(base)
    const wsDir = path.join(realBase, 'ws')
    await fs.mkdir(wsDir, { recursive: true })

    const s1Path = path.join(realBase, 'remote-url-s1.jsonl')
    await fs.writeFile(
      s1Path,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-18T10:00:00Z',
          content:
            '参考 [Rust Wiki](https://en.wikipedia.org/wiki/Rust_(programming_language)) 和 https://GitHub.com:443/org/demo/issues/7，过滤 https://example.com/x 和 https://user:pw@secret.local/a\n```sh\ncurl https://fenced-ignored.dev/api\n```'
        })
      ].join('\n'),
      'utf8'
    )
    const s2Path = path.join(realBase, 'remote-url-s2.jsonl')
    await fs.writeFile(
      s2Path,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T11:00:00Z',
        content: '跟进 https://github.com/org/demo/issues/7'
      }),
      'utf8'
    )

    const harness: SshExecFileFn = (_file, _args, options, callback) =>
      execFile(process.execPath, ['-e', REMOTE_RUNNER_JS], options, callback)

    const res = await discoverRemoteMentions(
      'mac-mini',
      {
        workspaceId: 'ws-remote-urls',
        workspaceName: 'ws',
        workspacePath: wsDir,
        workspaceRole: 'bot',
        maxSessions: 15,
        pinnedNotePaths: [],
        preDiscoveredHits: [
          {
            agent: 'antigravity',
            sessionId: 'r-url-2',
            title: 'Remote S2',
            cwd: wsDir,
            updatedAt: '2026-12-18T11:00:00Z',
            source: { presence: 'present', filePath: s2Path }
          },
          {
            agent: 'antigravity',
            sessionId: 'r-url-1',
            title: 'Remote S1',
            cwd: wsDir,
            updatedAt: '2026-12-18T10:00:00Z',
            source: { presence: 'present', filePath: s1Path }
          }
        ]
      },
      harness
    )

    assert.equal(res.scannedSessions, 2)
    assert.equal(res.files.length, 2)
    const byUrl = new Map(res.files.map((f) => [f.path, f]))
    const issue = byUrl.get('https://github.com/org/demo/issues/7')
    assert.ok(issue)
    assert.equal(issue.entryKind, 'url')
    assert.equal(issue.category, 'url')
    assert.equal(issue.exists, true)
    assert.equal(issue.name, 'org/demo#7')
    assert.equal(issue.displayPath, 'github.com/org/demo/issues/7')
    assert.equal(issue.mentionCount, 2)
    assert.equal(issue.mentions.length, 2)

    const wiki = byUrl.get('https://en.wikipedia.org/wiki/Rust_(programming_language)')
    assert.ok(wiki)
    assert.equal(wiki.name, 'Rust Wiki')
    assert.equal(byUrl.has('https://example.com/x'), false)
    assert.equal(byUrl.has('https://fenced-ignored.dev/api'), false)
  })
})
