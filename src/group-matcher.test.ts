import { assert, describe, test } from 'orca/testing'
import {
  classifyWorkspaceRole,
  normalizeGroupMode,
  normalizeMaxSessions,
  normalizePosixPath,
  parseEditableRootDirs,
  parseRemoteHostSshMap,
  removeRemoteSshMapping,
  resolveRemoteSshAlias,
  upsertRemoteSshMapping,
  validateSshAlias,
  validateSshHostKey
} from './group-matcher'

describe('universal workspace role classification and settings parsing', () => {
  test('classifies group, bot, repo, and folder workspaces accurately', () => {
    assert.equal(
      classifyWorkspaceRole('folder', '/Users/alice/.orca/bots/group-design-review'),
      'group'
    )
    assert.equal(
      classifyWorkspaceRole('folder', 'C:\\Users\\alice\\.orca\\bots\\group-alpha'),
      'group'
    )
    assert.equal(classifyWorkspaceRole('folder', '/Users/alice/.orca/bots/plugin-creator'), 'bot')
    assert.equal(classifyWorkspaceRole('folder', '/Users/alice/.orca/bots/design-bot'), 'bot')
    assert.equal(classifyWorkspaceRole('folder', '/Users/alice/Developer/notes-folder'), 'folder')
    assert.equal(classifyWorkspaceRole('worktree', '/Users/alice/Developer/repos/my-app'), 'repo')
    assert.equal(
      classifyWorkspaceRole('worktree', '/Users/alice/.orca/bots/group-like-repo'),
      'repo'
    )
    assert.equal(normalizePosixPath('C:\\a\\\\b\\c'), 'C:/a/b/c')
  })

  test('parses editableRootDirs and normalizes maxSessionsToScan', () => {
    assert.deepEqual(
      parseEditableRootDirs('# comment\n\n~/Documents/notes\n/opt/shared\n'),
      ['~/Documents/notes', '/opt/shared']
    )
    assert.equal(normalizeMaxSessions(undefined), 15)
    assert.equal(normalizeMaxSessions(0), 1)
    assert.equal(normalizeMaxSessions(99), 50)
    assert.equal(normalizeMaxSessions(20), 20)
  })
})

describe('remoteHostSshMap parsing and SSH alias validation', () => {
  test('parses key=alias lines and JSON object syntax', () => {
    const lineEntries = parseRemoteHostSshMap(
      ['# Mac mini server', '', 'runtime:abc123 = mac-mini', 'ssh:lab = lab-box'].join('\n')
    )
    assert.deepEqual(lineEntries, [
      { key: 'runtime:abc123', alias: 'mac-mini' },
      { key: 'ssh:lab', alias: 'lab-box' }
    ])

    const jsonEntries = parseRemoteHostSshMap('{"runtime:abc123": "mac-mini", "*": "fallback-host"}')
    assert.deepEqual(jsonEntries, [
      { key: 'runtime:abc123', alias: 'mac-mini' },
      { key: '*', alias: 'fallback-host' }
    ])
  })

  test('resolves exact hostId, runtimeHostId, environmentName, workspace name, longest prefix, and wildcard fallback', () => {
    const raw = [
      'runtime:exact-1=mini-exact',
      'runtime:rt-99=mini-runtime-id',
      'mac-mini=mini-env-alias',
      'runtime:=mini-runtime',
      'runtime:prod-=mini-prod',
      'Research Group=mini-named',
      '*=mini-default'
    ].join('\n')

    assert.deepEqual(
      resolveRemoteSshAlias(raw, { hostId: 'runtime:exact-1', workspaceName: 'Other' }),
      { kind: 'mapped', key: 'runtime:exact-1', alias: 'mini-exact' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, {
        hostId: 'runtime:env-unknown',
        runtimeHostId: 'runtime:rt-99',
        workspaceName: 'Other'
      }),
      { kind: 'mapped', key: 'runtime:rt-99', alias: 'mini-runtime-id' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, {
        hostId: 'runtime:env-123',
        environmentName: 'mac-mini',
        workspaceName: 'Project | Research Bot'
      }),
      { kind: 'mapped', key: 'mac-mini', alias: 'mini-env-alias' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, { hostId: 'runtime:prod-99', workspaceName: 'Other' }),
      { kind: 'mapped', key: 'runtime:prod-', alias: 'mini-prod' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, { hostId: 'runtime:dev-1', workspaceName: 'Other' }),
      { kind: 'mapped', key: 'runtime:', alias: 'mini-runtime' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, { hostId: 'ssh:unknown', workspaceName: 'Research Group' }),
      { kind: 'mapped', key: 'Research Group', alias: 'mini-named' }
    )
    assert.deepEqual(
      resolveRemoteSshAlias(raw, { hostId: 'ssh:other', workspaceName: 'Other' }),
      { kind: 'mapped', key: '*', alias: 'mini-default' }
    )
    assert.deepEqual(resolveRemoteSshAlias('', { hostId: 'runtime:abc' }), { kind: 'unmapped' })
  })

  test('strictly validates SSH aliases against option injection and shell chars', () => {
    assert.equal(validateSshAlias('mac-mini'), true)
    assert.equal(validateSshAlias('user@192.168.1.10'), true)
    assert.equal(validateSshAlias('dev_box.local:2222'), true)

    assert.equal(validateSshAlias('-oProxyCommand=id'), false)
    assert.equal(validateSshAlias('--help'), false)
    assert.equal(validateSshAlias('mac mini'), false)
    assert.equal(validateSshAlias('host;whoami'), false)
    assert.equal(validateSshAlias('host$(id)'), false)
    assert.equal(validateSshAlias(''), false)

    const invalidResult = resolveRemoteSshAlias('runtime:1=-oProxyCommand=evil', { hostId: 'runtime:1' })
    assert.equal(invalidResult.kind, 'invalid')
  })

  test('normalizes group mode setting cleanly', () => {
    assert.equal(normalizeGroupMode('time'), 'time')
    assert.equal(normalizeGroupMode('topic'), 'topic')
    assert.equal(normalizeGroupMode('session'), 'session')
    assert.equal(normalizeGroupMode('invalid'), 'time')
  })

  test('upserts and removes SSH mappings cleanly from both key=alias lines and JSON inputs', () => {
    assert.equal(validateSshHostKey('mac-mini'), true)
    assert.equal(validateSshHostKey('runtime:abc-123'), true)
    assert.equal(validateSshHostKey('bad=key'), false)
    assert.equal(validateSshHostKey('line1\nline2'), false)
    assert.equal(validateSshHostKey(''), false)

    const fromLines = upsertRemoteSshMapping('gpu=gpu-server\n# comment\n', 'mac-mini', 'mac-mini')
    assert.equal(fromLines, 'gpu=gpu-server\nmac-mini=mac-mini')

    // Updating existing key replaces in place without duplicating
    const updated = upsertRemoteSshMapping(fromLines, 'mac-mini', 'mini-lan')
    assert.equal(updated, 'gpu=gpu-server\nmac-mini=mini-lan')

    // JSON input seamlessly converts and preserves other keys
    const fromJson = upsertRemoteSshMapping('{"runtime:old":"box-1"}', 'mac-mini', 'mac-mini')
    assert.equal(fromJson, 'runtime:old=box-1\nmac-mini=mac-mini')

    // Remove removes only target key
    assert.equal(removeRemoteSshMapping(fromJson, 'runtime:old'), 'mac-mini=mac-mini')
    assert.equal(removeRemoteSshMapping('mac-mini=mac-mini', 'mac-mini'), '')

    // Rejects unsafe alias on upsert
    assert.throws(() => upsertRemoteSshMapping('', 'mac-mini', '-oProxyCommand=evil'))
  })
})
