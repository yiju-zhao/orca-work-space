import { assert, describe, test } from 'orca/testing'
import {
  buildSuggestedSshMappings,
  createPairedWorkspaceResolver,
  findFocusedWorkspace,
  isValidEnvironmentSelector,
  type CliExecFileFn
} from './paired-resolver'

describe('paired workspace ID matching and selector validation', () => {
  test('matches exact IDs and canonicalized runtime-prefixed IDs unambiguously', () => {
    const workspaces = [
      { id: 'folder:aaa', name: 'Local Bot' },
      { id: 'runtime:env-1::folder:bbb', name: 'Remote Bot' },
      { id: 'folder:ccc', name: 'Canonical Bot' }
    ]

    assert.equal(findFocusedWorkspace('folder:aaa', workspaces)?.name, 'Local Bot')
    assert.equal(findFocusedWorkspace('folder:bbb', workspaces)?.name, 'Remote Bot')
    assert.equal(findFocusedWorkspace('runtime:env-2::folder:ccc', workspaces)?.name, 'Canonical Bot')
    assert.equal(findFocusedWorkspace('folder:missing', workspaces), null)

    // Ambiguous suffix matches must return null rather than guessing
    const ambiguous = [
      { id: 'runtime:env-1::folder:dup', name: 'One' },
      { id: 'runtime:env-2::folder:dup', name: 'Two' }
    ]
    assert.equal(findFocusedWorkspace('folder:dup', ambiguous), null)
  })

  test('validates environment selectors safely against option injection', () => {
    assert.equal(isValidEnvironmentSelector('11111111-2222-3333-4444-555555555555'), true)
    assert.equal(isValidEnvironmentSelector('mac-mini'), true)
    assert.equal(isValidEnvironmentSelector('-oProxyCommand=evil'), false)
    assert.equal(isValidEnvironmentSelector('env;rm -rf /'), false)
    assert.equal(isValidEnvironmentSelector('env with space'), false)
    assert.equal(isValidEnvironmentSelector(''), false)
  })

  test('builds both hostId and environmentName suggested SSH mappings', () => {
    assert.deepEqual(buildSuggestedSshMappings('runtime:env-123', 'mac-mini'), {
      suggestedMapping: 'runtime:env-123=mac-mini',
      alternateMapping: 'mac-mini=mac-mini'
    })
    assert.deepEqual(buildSuggestedSshMappings('runtime:env-123', null), {
      suggestedMapping: 'runtime:env-123=mac-mini'
    })
  })
})

describe('createPairedWorkspaceResolver via Orca CLI', () => {
  test('resolves paired folder-workspace and git rows, orders by lastUsedAt, and caches results', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    let fakeTime = 1000

    const fakeExec: CliExecFileFn = (file, args, _options, callback) => {
      calls.push({ file, args })
      if (args[0] === 'environment' && args[1] === 'list') {
        callback(
          null,
          JSON.stringify({
            ok: true,
            result: {
              environments: [
                {
                  id: 'env-older',
                  name: 'old-server',
                  runtimeId: 'rt-older',
                  lastUsedAt: 100
                },
                {
                  id: 'env-mini',
                  name: 'mac-mini',
                  runtimeId: 'rt-mini',
                  lastUsedAt: 999
                },
                {
                  id: '--bad-selector',
                  name: 'evil',
                  lastUsedAt: 9999
                }
              ]
            }
          }),
          ''
        )
        return
      }
      if (args[0] === 'worktree' && args[1] === 'ps' && args[3] === 'env-mini') {
        callback(
          null,
          JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  workspaceKind: 'folder-workspace',
                  worktreeId: 'folder:bot-1',
                  hostId: 'local',
                  repo: 'Bots',
                  path: '/Users/alice/.orca/bots/research-bot',
                  branch: '',
                  displayName: 'Project | Research Bot',
                  bot: 'Project | Research Bot',
                  environment: { id: 'env-mini', name: 'mac-mini' }
                },
                {
                  workspaceKind: 'folder-workspace',
                  worktreeId: 'folder:group-1',
                  hostId: 'local',
                  repo: 'Bots',
                  path: '/Users/alice/.orca/bots/group-design-review',
                  branch: '',
                  displayName: 'design-review',
                  environment: { id: 'env-mini', name: 'mac-mini' }
                },
                {
                  workspaceKind: 'git',
                  worktreeId: 'repo-1::/Users/alice/dev/app',
                  hostId: 'local',
                  repo: 'app',
                  path: '/Users/alice/dev/app',
                  branch: 'main',
                  displayName: 'main',
                  environment: { id: 'env-mini', name: 'mac-mini' }
                }
              ]
            }
          }),
          ''
        )
        return
      }
      callback(new Error('unreachable environment'), '', 'timeout')
    }

    const resolver = createPairedWorkspaceResolver({
      execFileImpl: fakeExec,
      orcaCommand: '/usr/local/bin/orca',
      cacheTtlMs: 30_000,
      now: () => fakeTime
    })

    // First lookup: checks env-mini FIRST because of higher lastUsedAt, skips --bad-selector
    const bot = await resolver.resolve('folder:bot-1')
    assert.deepEqual(bot, {
      id: 'folder:bot-1',
      kind: 'folder',
      name: 'Project | Research Bot',
      project: 'Bots',
      path: '/Users/alice/.orca/bots/research-bot',
      branch: null,
      hostId: 'runtime:env-mini',
      runtimeHostId: 'runtime:rt-mini',
      environmentName: 'mac-mini'
    })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].file, '/usr/local/bin/orca')
    assert.deepEqual(calls[0].args, ['environment', 'list', '--json'])
    assert.deepEqual(calls[1].args, ['worktree', 'ps', '--environment', 'env-mini', '--limit', '200', '--json'])

    // Second lookup on same paired environment hits warm cache (zero extra CLI calls)
    const group = await resolver.resolve('folder:group-1')
    assert.equal(group?.kind, 'folder')
    assert.equal(group?.path, '/Users/alice/.orca/bots/group-design-review')
    assert.equal(group?.environmentName, 'mac-mini')
    assert.equal(calls.length, 2)

    // Git workspace on paired server maps to kind: 'worktree'
    const gitWs = await resolver.resolve('repo-1::/Users/alice/dev/app')
    assert.equal(gitWs?.kind, 'worktree')
    assert.equal(calls.length, 2)

    // listEnvironmentWorkspaces reuses the warm 30s cache when queried by name, id, or runtimeId
    const byName = await resolver.listEnvironmentWorkspaces('mac-mini')
    assert.equal(byName.length, 3)
    const byId = await resolver.listEnvironmentWorkspaces('env-mini')
    assert.equal(byId.length, 3)
    const byRuntime = await resolver.listEnvironmentWorkspaces('rt-mini')
    assert.equal(byRuntime.length, 3)
    assert.equal(calls.length, 2)

    // Invalid selectors return [] without calling CLI
    assert.deepEqual(await resolver.listEnvironmentWorkspaces('--evil'), [])
    assert.equal(calls.length, 2)

    // Force refresh re-queries CLI
    fakeTime += 5000
    await resolver.resolve('folder:bot-1', { forceRefresh: true })
    assert.equal(calls.length, 4)
  })
})
