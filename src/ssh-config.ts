import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { validateSshAlias } from './group-matcher'

const HOST_DIRECTIVE_RE = /^Host(?:\s+|=)(.+)$/i
const MAX_SSH_CONFIG_BYTES = 512 * 1024
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/
const IPV6_LITERAL_RE = /^[0-9a-fA-F:]+$/

/**
 * Pure, read-only parser extracting ONLY valid `Host` alias tokens from ~/.ssh/config text.
 * Ignores wildcards (*, ?, !), comments (#), invalid tokens, and all other directives
 * (never touches IdentityFile or private key files).
 */
export function parseSshConfigHostAliases(configText: string): string[] {
  if (typeof configText !== 'string' || !configText) {
    return []
  }
  const aliases: string[] = []
  const seen = new Set<string>()

  for (const rawLine of configText.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/#.*$/, '').trim()
    if (!withoutComment) {
      continue
    }
    const match = HOST_DIRECTIVE_RE.exec(withoutComment)
    if (!match) {
      continue
    }
    const tokens = match[1].trim().split(/\s+/)
    for (const token of tokens) {
      if (!token) {
        continue
      }
      if (token.includes('*') || token.includes('?') || token.startsWith('!')) {
        continue
      }
      if (!validateSshAlias(token)) {
        continue
      }
      if (!seen.has(token)) {
        seen.add(token)
        aliases.push(token)
      }
    }
  }

  return aliases
}

export async function readLocalSshConfigAliases(homeDir: string = os.homedir()): Promise<string[]> {
  const configPath = path.join(homeDir, '.ssh', 'config')
  try {
    const st = await fs.stat(configPath)
    if (!st.isFile() || st.size === 0 || st.size > MAX_SSH_CONFIG_BYTES) {
      return []
    }
    const text = await fs.readFile(configPath, 'utf8')
    return parseSshConfigHostAliases(text)
  } catch {
    return []
  }
}

/**
 * Discovers ONLY real Host entries present in the user's ~/.ssh/config.
 * Never merges Orca display names that may not resolve in SSH.
 */
export async function discoverSshAliases(
  options: { homeDir?: string } = {}
): Promise<string[]> {
  return readLocalSshConfigAliases(options.homeDir)
}

export function isRawIpLiteral(alias: string): boolean {
  const trimmed = alias.trim()
  if (!trimmed) {
    return false
  }
  if (IPV4_LITERAL_RE.test(trimmed)) {
    return true
  }
  return trimmed.includes(':') && trimmed.split(':').length >= 3 && IPV6_LITERAL_RE.test(trimmed)
}

/**
 * Recommends an SSH alias ONLY when a real ~/.ssh/config entry matches environmentName.
 * Returns null if no real entry matches (never guesses an unrelated alias).
 */
export function recommendSshAlias(
  aliases: readonly string[],
  environmentName?: string | null
): string | null {
  if (!aliases.length) {
    return null
  }
  const env = environmentName?.trim().toLowerCase() || ''
  if (!env) {
    return null
  }
  // 1. Exact case-insensitive match
  const exact = aliases.find((a) => a.toLowerCase() === env)
  if (exact) {
    return exact
  }
  // 2. Prefix match either way
  const prefix = aliases.find((a) => {
    const lower = a.toLowerCase()
    return lower.startsWith(env) || env.startsWith(lower)
  })
  if (prefix) {
    return prefix
  }
  // 3. Substring match either way
  const sub = aliases.find((a) => {
    const lower = a.toLowerCase()
    return lower.includes(env) || env.includes(lower)
  })
  return sub ?? null
}

/**
 * Ranks real ~/.ssh/config aliases: matched recommended alias first (if any),
 * then named aliases (non-IP literals), then raw IP literals last.
 */
export function rankSshAliases(
  aliases: readonly string[],
  environmentName?: string | null
): { aliases: string[]; recommended: string | null } {
  if (!aliases.length) {
    return { aliases: [], recommended: null }
  }
  const unique: string[] = []
  const seen = new Set<string>()
  for (const a of aliases) {
    if (a && !seen.has(a)) {
      seen.add(a)
      unique.push(a)
    }
  }
  const recommended = recommendSshAlias(unique, environmentName)
  const named: string[] = []
  const rawIps: string[] = []
  for (const alias of unique) {
    if (alias === recommended) {
      continue
    }
    if (isRawIpLiteral(alias)) {
      rawIps.push(alias)
    } else {
      named.push(alias)
    }
  }
  const ranked = recommended ? [recommended, ...named, ...rawIps] : [...named, ...rawIps]
  return { aliases: ranked, recommended }
}
