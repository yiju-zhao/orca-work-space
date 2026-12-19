import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import {
  discoverSshAliases,
  isRawIpLiteral,
  parseSshConfigHostAliases,
  rankSshAliases,
  readLocalSshConfigAliases,
  recommendSshAlias
} from './ssh-config'

const tempDirs: string[] = []

async function makeTempHome(prefix: string): Promise<string> {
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

describe('SSH config Host alias discovery', () => {
  test('parses valid Host aliases while ignoring comments, wildcards, negations, invalid options, and other directives', () => {
    const config = [
      '# Personal SSH config',
      'Host *',
      '  ServerAliveInterval 60',
      '  IdentityFile ~/.ssh/id_ed25519',
      '',
      'Host mac-mini mini-lan # home server',
      '  HostName 192.0.2.5',
      '  User alice',
      '',
      'Host *.internal !bastion-bad prod-? -oProxyCommand=evil',
      'Host=gpu-server',
      'Host mac-mini # duplicate should be deduped',
      'Host bad;alias good_box.local:2222'
    ].join('\n')

    assert.deepEqual(parseSshConfigHostAliases(config), [
      'mac-mini',
      'mini-lan',
      'gpu-server',
      'good_box.local:2222'
    ])
  })

  test('reads ONLY real ~/.ssh/config Host entries and handles missing config gracefully', async () => {
    const emptyHome = await makeTempHome('ssh-empty-')
    assert.deepEqual(await readLocalSshConfigAliases(emptyHome), [])
    assert.deepEqual(await discoverSshAliases({ homeDir: emptyHome }), [])

    const homeWithConfig = await makeTempHome('ssh-valid-')
    await fs.mkdir(path.join(homeWithConfig, '.ssh'), { recursive: true })
    await fs.writeFile(
      path.join(homeWithConfig, '.ssh', 'config'),
      'Host 192.0.2.10\n  User alice\nHost dev-box\n  HostName 10.0.0.2\n',
      'utf8'
    )
    assert.deepEqual(await discoverSshAliases({ homeDir: homeWithConfig }), [
      '192.0.2.10',
      'dev-box'
    ])
  })

  test('recommends alias ONLY on real match (null otherwise) and ranks named aliases ahead of raw IP literals', () => {
    assert.equal(isRawIpLiteral('192.0.2.20'), true)
    assert.equal(isRawIpLiteral('192.168.1.5:2222'), true)
    assert.equal(isRawIpLiteral('mac-mini'), false)
    assert.equal(isRawIpLiteral('dev-box'), false)

    assert.equal(recommendSshAlias(['gpu-server', 'mac-mini'], 'mac-mini'), 'mac-mini')
    assert.equal(recommendSshAlias(['gpu-server', 'Mac-Mini'], 'mac-mini'), 'Mac-Mini')
    assert.equal(recommendSshAlias(['gpu-server', 'mac-mini-lan'], 'mac-mini'), 'mac-mini-lan')
    assert.equal(recommendSshAlias(['gpu-server', 'home-mini-box'], 'mini'), 'home-mini-box')

    // No match in real ~/.ssh/config -> MUST return null, never guess an unrelated alias!
    assert.equal(recommendSshAlias(['192.0.2.10', 'dev-box', 'build-host'], 'mac-mini'), null)
    assert.equal(recommendSshAlias(['dev-box'], null), null)
    assert.equal(recommendSshAlias([], 'mac-mini'), null)

    const rankedWithMatch = rankSshAliases(
      ['192.0.2.10', '198.51.100.10', 'dev-box', 'gpu-server', 'mac-mini', '203.0.113.10'],
      'mac-mini'
    )
    assert.equal(rankedWithMatch.recommended, 'mac-mini')
    assert.equal(rankedWithMatch.aliases[0], rankedWithMatch.recommended)
    assert.deepEqual(rankedWithMatch.aliases, [
      'mac-mini',
      'dev-box',
      'gpu-server',
      '192.0.2.10',
      '198.51.100.10',
      '203.0.113.10'
    ])

    const rankedNoMatch = rankSshAliases(
      ['192.0.2.10', 'dev-box', '198.51.100.10', 'build-host'],
      'mac-mini'
    )
    assert.equal(rankedNoMatch.recommended, null)
    assert.deepEqual(rankedNoMatch.aliases, [
      'dev-box',
      'build-host',
      '192.0.2.10',
      '198.51.100.10'
    ])
  })
})
