import { assert, describe, test } from 'orca/testing'
import {
  isPathContained,
  isSensitiveCredentialPath,
  isWithinEditableRoots,
  validateRelPath
} from './path-safety'

describe('relative path validation for note creation', () => {
  test('accepts clean relative .md paths', () => {
    assert.equal(validateRelPath('NOTES.md', { markdownOnly: true }).ext, '.md')
    assert.equal(validateRelPath('notes/2026/summary.MD', { markdownOnly: true }).ext, '.md')
  })

  test('rejects traversal, absolute paths, NUL, backslashes, drive prefixes, dot-dirs, and non-md', () => {
    const badPaths = [
      '',
      '   ',
      '..',
      '../secret.md',
      'a/../b.md',
      'a/./b.md',
      '/etc/passwd',
      '/NOTES.md',
      'notes/',
      'a//b.md',
      'a\\b.md',
      'C:notes.md',
      'notes\0.md',
      'notes\n.md',
      '.git/NOTES.md',
      '.agents/skills/foo.md',
      '.claude/settings.json',
      '.orca/config.json',
      '.hidden.md',
      'node_modules/README.md',
      '.DS_Store',
      '.md',
      'script.sh',
      'app.js',
      'secrets.env'
    ]
    for (const p of badPaths) {
      assert.throws(() => validateRelPath(p, { markdownOnly: true }), `Expected rejection for "${p}"`)
    }
  })

  test('isPathContained and isWithinEditableRoots enforce exact directory boundaries', () => {
    assert.equal(isPathContained('/tmp/ws-a', '/tmp/ws-a/NOTES.md', '/'), true)
    assert.equal(isPathContained('/tmp/ws-a', '/tmp/ws-ab/NOTES.md', '/'), false)

    const roots = ['/Users/alice/repo', '/Users/alice/.orca/bots']
    assert.equal(isWithinEditableRoots('/Users/alice/repo/NOTES.md', roots, '/'), true)
    assert.equal(isWithinEditableRoots('/Users/alice/.orca/bots/bot-1/SOUL.md', roots, '/'), true)
    assert.equal(isWithinEditableRoots('/Users/alice/other/doc.md', roots, '/'), false)
  })
})

describe('sensitive credential path denylist', () => {
  test('blocks SSH keys, cloud/auth dirs, .env files, private keys, and credential JSONs', () => {
    const home = '/Users/alice'
    const blocked = [
      '/Users/alice/.ssh/id_rsa',
      '/Users/alice/.ssh/id_ed25519.pub',
      '/Users/alice/.aws/credentials',
      '/Users/alice/.gnupg/secring.gpg',
      '/Users/alice/.kube/config',
      '/Users/alice/.mcp-auth/tokens.json',
      '/Users/alice/repo/.env',
      '/Users/alice/repo/.env.production',
      '/Users/alice/certs/server.pem',
      '/Users/alice/certs/private.key',
      '/Users/alice/certs/bundle.p12',
      '/Users/alice/certs/cert.pfx',
      '/Users/alice/.npmrc',
      '/Users/alice/.netrc',
      '/Users/alice/repo/credentials.json',
      '/Users/alice/repo/client_secret_123.json'
    ]
    for (const p of blocked) {
      assert.equal(isSensitiveCredentialPath(p, home), true, `Expected sensitive block for ${p}`)
    }

    const allowed = [
      '/Users/alice/repo/NOTES.md',
      '/Users/alice/repo/package.json',
      '/Users/alice/repo/src/worker.ts',
      '/Users/alice/.orca/bots/bot-1/MEMORY.md'
    ]
    for (const p of allowed) {
      assert.equal(isSensitiveCredentialPath(p, home), false, `Expected allowed for ${p}`)
    }
  })
})
