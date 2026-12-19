import os from 'node:os'
import path from 'node:path'
import type { HostErrorCode } from 'orca/worker'
import type { FileCategory } from './protocol'

export const SUPPORTED_MENTION_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.jsonl',
  '.ndjson',
  '.html',
  '.htm',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.gif',
  '.pdf',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.toml',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.sh',
  '.rs',
  '.go',
  '.sql',
  '.css',
  '.scss',
  '.log',
  '.tex',
  '.ipynb',
  '.xml',
  '.conf',
  '.ini',
  '.cfg',
  '.properties',
  '.drawio',
  '.dbml',
  '.mmd',
  '.mermaid',
  '.excalidraw',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.docx',
  '.xlsx',
  '.pptx',
  '.rtf',
  '.epub',
  '.mp4',
  '.mov',
  '.mp3',
  '.wav',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.java',
  '.kt',
  '.swift',
  '.rb',
  '.php',
  '.lua',
  '.zig',
  '.proto',
  '.graphql',
  '.tf',
  '.hcl',
  '.diff',
  '.patch',
  '.sqlite',
  '.db',
  '.parquet',
  '.npy',
  '.npz'
])

export const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'])
export const EDITABLE_EXTENSIONS = new Set(['.md', '.txt', '.json'])
export const SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])
export const DANGEROUS_EXTERNAL_OPEN_EXTENSIONS = new Set([
  '.app',
  '.command',
  '.sh',
  '.zsh',
  '.bash',
  '.csh',
  '.fish',
  '.pkg',
  '.dmg',
  '.mpkg',
  '.scpt',
  '.applescript',
  '.workflow',
  '.action',
  '.exe',
  '.bat',
  '.cmd',
  '.msi',
  '.ps1',
  '.vbs',
  '.jar'
])

/** Stay well below Orca's 1 MiB JSON IPC cap for plugin.request answers. */
export const MAX_TEXT_BYTES = 700 * 1024
/** Max size supported when fetching a read-only remote SSH preview copy for external open. */
export const MAX_REMOTE_PREVIEW_BYTES = 16 * 1024 * 1024
export const MAX_TREE_DEPTH = 12

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.mcp-auth'])
const SENSITIVE_KEY_EXTS = new Set(['.pem', '.key', '.p12', '.pfx'])
const SENSITIVE_EXACT_NAMES = new Set(['.env', '.npmrc', '.netrc', 'credentials.json'])

export type PluginError = Error & { code: HostErrorCode }

export function createPluginError(code: HostErrorCode, message: string): PluginError {
  const error = new Error(message) as PluginError
  error.code = code
  return error
}

export function isSkippedName(name: string): boolean {
  return !name || name.startsWith('.') || SKIP_NAMES.has(name)
}

export function expandTildePath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') {
    return homeDir
  }
  if (trimmed.startsWith('~/')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

export function isSensitiveCredentialPath(absPath: string, homeDir: string = os.homedir()): boolean {
  if (typeof absPath !== 'string' || !absPath.trim()) {
    return true
  }
  const normalized = absPath.trim().replace(/\\/g, '/')
  const normalizedHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '')

  // Check sensitive directory prefixes under home or anywhere in path segments.
  for (const dir of SENSITIVE_DIR_SEGMENTS) {
    if (
      normalized === `${normalizedHome}/${dir}` ||
      normalized.startsWith(`${normalizedHome}/${dir}/`) ||
      normalized.includes(`/${dir}/`) ||
      normalized.endsWith(`/${dir}`)
    ) {
      return true
    }
  }

  const base = path.posix.basename(normalized).toLowerCase()
  if (!base) {
    return false
  }
  if (SENSITIVE_EXACT_NAMES.has(base)) {
    return true
  }
  if (base.startsWith('.env.')) {
    return true
  }
  if (
    base === 'id_rsa' ||
    base.startsWith('id_rsa.') ||
    base === 'id_ed25519' ||
    base.startsWith('id_ed25519.') ||
    base === 'id_ecdsa' ||
    base.startsWith('id_ecdsa.') ||
    base === 'id_dsa' ||
    base.startsWith('id_dsa.')
  ) {
    return true
  }
  const ext = path.posix.extname(base)
  if (SENSITIVE_KEY_EXTS.has(ext)) {
    return true
  }
  if (ext === '.json' && base.includes('secret')) {
    return true
  }
  return false
}

export type ValidatedRelPath = {
  relPath: string
  ext: string
  segments: string[]
}

export function validateRelPath(
  input: unknown,
  options: { requireAllowedExt?: boolean; markdownOnly?: boolean } = {}
): ValidatedRelPath {
  if (typeof input !== 'string') {
    throw createPluginError('invalid_params', 'Path must be a string.')
  }
  const relPath = input.trim()
  if (!relPath) {
    throw createPluginError('invalid_params', 'Path cannot be empty.')
  }
  if (relPath.length > 512) {
    throw createPluginError('invalid_params', 'Path is too long.')
  }
  if (relPath.includes('\0') || CONTROL_CHARS_RE.test(relPath)) {
    throw createPluginError('invalid_params', 'Path contains invalid control characters.')
  }
  if (relPath.includes('\\')) {
    throw createPluginError('invalid_params', 'Path must use "/" separators and cannot contain backslashes.')
  }
  if (relPath.startsWith('/') || relPath.endsWith('/')) {
    throw createPluginError('invalid_params', 'Path must be a relative path without leading or trailing "/".')
  }
  if (WINDOWS_DRIVE_RE.test(relPath)) {
    throw createPluginError('invalid_params', 'Drive-prefixed paths are not allowed.')
  }

  const segments = relPath.split('/')
  if (segments.length > MAX_TREE_DEPTH + 1) {
    throw createPluginError('invalid_params', 'Path nesting exceeds maximum allowed depth.')
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw createPluginError('invalid_params', `Path segment "${seg}" is not allowed.`)
    }
    if (isSkippedName(seg)) {
      throw createPluginError('not_permitted', `Access to "${seg}" is not allowed.`)
    }
  }

  const fileName = segments[segments.length - 1]
  const ext = path.posix.extname(fileName).toLowerCase()
  const requireAllowedExt = options.requireAllowedExt !== false

  if (requireAllowedExt) {
    if (!ext || fileName === ext) {
      throw createPluginError('not_permitted', 'File must have a valid name and supported extension.')
    }
    if (!SUPPORTED_MENTION_EXTENSIONS.has(ext)) {
      throw createPluginError('not_permitted', `File extension "${ext}" is not supported.`)
    }
  }

  if (options.markdownOnly && ext !== '.md') {
    throw createPluginError('invalid_params', 'New notes must use the .md extension.')
  }

  return { relPath, ext, segments }
}

export function isPathContained(realRoot: string, realTarget: string, sep: string = path.sep): boolean {
  const normalizedRoot =
    realRoot.endsWith(sep) && realRoot.length > sep.length ? realRoot.slice(0, -sep.length) : realRoot
  if (realTarget === normalizedRoot) {
    return true
  }
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`
  return realTarget.startsWith(prefix)
}

export function isWithinEditableRoots(
  realTarget: string,
  editableRealRoots: readonly string[],
  sep: string = path.sep
): boolean {
  for (const root of editableRealRoots) {
    if (root && isPathContained(root, realTarget, sep)) {
      return true
    }
  }
  return false
}

export function isBinaryExtension(ext: string): boolean {
  return BINARY_EXTENSIONS.has(ext.toLowerCase())
}

export function isEditableExtension(ext: string): boolean {
  return EDITABLE_EXTENSIONS.has(ext.toLowerCase())
}

export function isDangerousExternalOpenPath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, '/')
  const base = path.posix.basename(normalized)
  const ext = path.posix.extname(base).toLowerCase()
  return Boolean(ext && DANGEROUS_EXTERNAL_OPEN_EXTENSIONS.has(ext))
}

/**
 * Sanitizes a filename for use inside the read-only remote preview temp directory:
 * strips all path separators, control chars, traversal sequences, and leading dots.
 */
export function sanitizePreviewBasename(rawName: string): string {
  const base = path.posix.basename(String(rawName || '').replace(/\\/g, '/'))
  const cleaned = base
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'preview.bin'
  }
  if (cleaned.length <= 120) {
    return cleaned
  }
  const ext = path.posix.extname(cleaned).slice(0, 16)
  const stem = cleaned.slice(0, Math.max(1, 120 - ext.length))
  return `${stem}${ext}`
}

export function classifyFileCategory(ext: string): FileCategory {
  const lower = ext.toLowerCase()
  if (lower === '.md') {
    return 'markdown'
  }
  if (BINARY_EXTENSIONS.has(lower)) {
    return 'image'
  }
  if (lower === '.html' || lower === '.htm') {
    return 'html'
  }
  if (lower === '.json' || lower === '.jsonl' || lower === '.ndjson') {
    return 'json'
  }
  if (
    lower === '.ts' ||
    lower === '.tsx' ||
    lower === '.js' ||
    lower === '.jsx' ||
    lower === '.mjs' ||
    lower === '.cjs' ||
    lower === '.py' ||
    lower === '.sh' ||
    lower === '.rs' ||
    lower === '.go' ||
    lower === '.sql' ||
    lower === '.css' ||
    lower === '.scss' ||
    lower === '.yaml' ||
    lower === '.yml' ||
    lower === '.toml' ||
    lower === '.xml' ||
    lower === '.tex' ||
    lower === '.ipynb' ||
    lower === '.conf' ||
    lower === '.ini' ||
    lower === '.cfg' ||
    lower === '.properties' ||
    lower === '.c' ||
    lower === '.cc' ||
    lower === '.cpp' ||
    lower === '.h' ||
    lower === '.hpp' ||
    lower === '.java' ||
    lower === '.kt' ||
    lower === '.swift' ||
    lower === '.rb' ||
    lower === '.php' ||
    lower === '.lua' ||
    lower === '.zig' ||
    lower === '.proto' ||
    lower === '.graphql' ||
    lower === '.tf' ||
    lower === '.hcl' ||
    lower === '.diff' ||
    lower === '.patch' ||
    lower === '.dbml' ||
    lower === '.mmd' ||
    lower === '.mermaid'
  ) {
    return 'code'
  }
  if (lower === '.txt' || lower === '.log' || lower === '.csv' || lower === '.tsv' || lower === '.rtf') {
    return 'text'
  }
  return 'other'
}

export function mimeTypeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.svg':
      return 'image/svg+xml'
    case '.gif':
      return 'image/gif'
    case '.html':
    case '.htm':
      return 'text/html'
    case '.json':
      return 'application/json'
    case '.md':
      return 'text/markdown'
    case '.txt':
    case '.log':
      return 'text/plain'
    default:
      return 'application/octet-stream'
  }
}

export function formatDisplayPath(
  absPath: string,
  workspacePath: string,
  homeDir: string = os.homedir()
): { displayPath: string; inWorkspace: boolean; relPathInWorkspace: string | null } {
  const normTarget = absPath.replace(/\\/g, '/')
  const normWs = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const normHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '')

  if (normWs && (normTarget === normWs || normTarget.startsWith(`${normWs}/`))) {
    const rel = normTarget === normWs ? '' : normTarget.slice(normWs.length + 1)
    return {
      displayPath: rel || path.posix.basename(normTarget),
      inWorkspace: true,
      relPathInWorkspace: rel || null
    }
  }
  if (normHome && normTarget.startsWith(`${normHome}/`)) {
    return {
      displayPath: `~/${normTarget.slice(normHome.length + 1)}`,
      inWorkspace: false,
      relPathInWorkspace: null
    }
  }
  return {
    displayPath: normTarget,
    inWorkspace: false,
    relPathInWorkspace: null
  }
}

export const MAX_URL_LENGTH = 2048

const BOILERPLATE_URL_HOSTS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'yourdomain.com',
  'your-domain.com',
  'schemas.openxmlformats.org',
  'schemas.microsoft.com'
])

const W3_NOISE_PATH_PREFIXES = [
  '/2000/svg',
  '/1999/xhtml',
  '/1999/xlink',
  '/2001/xmlschema',
  '/2000/xmlns'
]

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_BRACKET_RE = /^\[[0-9a-f:]+\]$/i
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const URL_TEMPLATE_NOISE_RE = /[<>{}]|\$\{|%3c|%3e|%7b|%7d|\.\.\./i

export function isValidUrlHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase()
  if (!host || host.length > 253) {
    return false
  }
  if (host === 'localhost') {
    return true
  }
  const v4 = IPV4_RE.exec(host)
  if (v4) {
    return (
      Number(v4[1]) <= 255 &&
      Number(v4[2]) <= 255 &&
      Number(v4[3]) <= 255 &&
      Number(v4[4]) <= 255
    )
  }
  if (IPV6_BRACKET_RE.test(host)) {
    return host.includes(':')
  }
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return false
  }
  const labels = host.split('.')
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) {
      return false
    }
  }
  const tld = labels[labels.length - 1]
  return /^[a-z]{2,63}$/.test(tld) || tld.startsWith('xn--')
}

export function isBoilerplateNoiseUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase()
  for (const bad of BOILERPLATE_URL_HOSTS) {
    if (host === bad || host.endsWith(`.${bad}`)) {
      return true
    }
  }
  const pLower = parsed.pathname.toLowerCase()
  if (host === 'www.w3.org' || host === 'w3.org') {
    for (const prefix of W3_NOISE_PATH_PREFIXES) {
      if (pLower === prefix || pLower.startsWith(`${prefix}/`)) {
        return true
      }
    }
  }
  if (host === 'purl.org' && (pLower === '/dc' || pLower.startsWith('/dc/'))) {
    return true
  }
  return false
}

/**
 * Strictly validates and normalizes an http/https URL.
 * When `filterNoise` is true, also rejects placeholder/template/boilerplate hosts.
 */
export function normalizeHttpUrl(
  raw: unknown,
  options: { filterNoise?: boolean } = {}
): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    trimmed.startsWith('-') ||
    CONTROL_CHARS_RE.test(trimmed) ||
    /\s/.test(trimmed)
  ) {
    return null
  }
  if (options.filterNoise && URL_TEMPLATE_NOISE_RE.test(trimmed)) {
    return null
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  if (parsed.username || parsed.password) {
    return null
  }
  if (!isValidUrlHostname(parsed.hostname)) {
    return null
  }
  if (options.filterNoise && isBoilerplateNoiseUrl(parsed)) {
    return null
  }

  let href = parsed.href
  // Strip empty trailing '?' or '#' when search/hash have no content.
  if (!parsed.search && !parsed.hash) {
    href = href.replace(/[?#]+$/, '')
  } else if (!parsed.hash && href.endsWith('#')) {
    href = href.slice(0, -1)
  }
  // Trim bare root trailing '/' (https://foo.com/ -> https://foo.com)
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash && href.endsWith('/')) {
    href = href.slice(0, -1)
  }

  if (href.length > MAX_URL_LENGTH || CONTROL_CHARS_RE.test(href)) {
    return null
  }
  return href
}

export function formatUrlDisplayPath(normalizedUrl: string): string {
  const withoutScheme = normalizedUrl.replace(/^https?:\/\//i, '')
  if (withoutScheme.endsWith('/') && !withoutScheme.slice(0, -1).includes('/')) {
    return withoutScheme.slice(0, -1)
  }
  return withoutScheme
}

const GENERIC_URL_LABELS = new Set([
  'link',
  'here',
  'url',
  'this',
  'more',
  'click',
  'click here',
  'source',
  'ref',
  'reference',
  'website',
  'site',
  'page',
  'doc',
  'docs',
  '链接',
  '点击',
  '点击这里',
  '点此',
  '查看',
  '详情',
  '原文',
  '地址',
  '网址',
  '这里'
])

export function cleanReadableUrlLabel(rawLabel: unknown, normalizedUrl: string): string | null {
  if (typeof rawLabel !== 'string') {
    return null
  }
  const cleaned = rawLabel
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length < 2) {
    return null
  }
  const lower = cleaned.toLowerCase()
  if (GENERIC_URL_LABELS.has(lower)) {
    return null
  }
  if (/^https?:\/\//i.test(cleaned)) {
    return null
  }
  const display = formatUrlDisplayPath(normalizedUrl).toLowerCase()
  if (lower === display || lower === display.replace(/^www\./, '')) {
    return null
  }
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned
}

export function deriveUrlDisplayName(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl)
    const rawHost = parsed.hostname.replace(/^www\./i, '')
    const host = parsed.port ? `${rawHost}:${parsed.port}` : rawHost
    const segs = parsed.pathname.split('/').filter(Boolean)

    if (rawHost === 'github.com' && segs.length >= 2) {
      const repo = `${segs[0]}/${segs[1]}`
      if (
        segs.length >= 4 &&
        (segs[2] === 'pull' || segs[2] === 'issues' || segs[2] === 'discussions') &&
        /^\d+$/.test(segs[3])
      ) {
        return `${repo}#${segs[3]}`
      }
      if (segs.length === 2) {
        return repo
      }
      const tail = segs[segs.length - 1]
      if (tail && tail !== segs[1]) {
        const candidate = `${repo}/${tail}`
        return candidate.length <= 56 ? candidate : `${candidate.slice(0, 55)}…`
      }
      return repo
    }

    if (segs.length === 0) {
      return host
    }

    const cleanPath = `/${segs.join('/')}`
    const combined = `${host}${cleanPath}`
    if (combined.length <= 56) {
      return combined
    }
    const lastSeg = segs[segs.length - 1]
    if (segs.length >= 2) {
      const compact = `${host}/…/${lastSeg}`
      if (compact.length <= 56) {
        return compact
      }
    }
    return `${combined.slice(0, 55)}…`
  } catch {
    return formatUrlDisplayPath(normalizedUrl).slice(0, 56)
  }
}
