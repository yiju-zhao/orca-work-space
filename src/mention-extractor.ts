import os from 'node:os'
import path from 'node:path'
import {
  SUPPORTED_MENTION_EXTENSIONS,
  cleanReadableUrlLabel,
  expandTildePath,
  isPathContained,
  isSensitiveCredentialPath,
  normalizeHttpUrl
} from './path-safety'

export type ParsedTranscriptMessage = {
  role: 'user' | 'assistant'
  text: string
  rawUserText?: string
  timestamp: string | null
  toolFilePaths?: string[]
}

export type ExtractedMention = {
  rawPath: string
  absPath: string
  lineStart?: number
  lineEnd?: number
  snippet: string
}

export type ExtractedUrlMention = {
  rawUrl: string
  normalizedUrl: string
  label?: string
  snippet: string
}

export type GroupTranscriptDetection = {
  matched: boolean
  botSpeaker: string | null
}

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g
const NOISE_TAG_BLOCKS_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/g
const ORCA_LIVE_HEADER_RE =
  /\[Orca:\s*(?:your live work now|your items in Needs you|your unread|your pending)[\s\S]*?\]\s*/gi

// Markdown file:// links AND bare file:///... URLs
const FILE_MD_LINK_RE =
  /\[([^\]]*)\]\(file:\/\/([^)\s#]+)(?:#L(\d+)(?:-L?(\d+))?)?\)/g
const BARE_FILE_URI_RE =
  /(^|[^\w])file:\/\/(\/[^\s"'`<>()[\]{}|,;，。；：！？、（）【】《》「」『』“”‘’#]+)(?:#L(\d+)(?:-L?(\d+))?)?/g

// Quoted or backticked absolute/tilde paths (allows spaces inside paths, e.g. Application Support)
const QUOTED_PATH_RE =
  /([`"'])((?:~\/|\/(?:Users|home|tmp|var|opt|private|Volumes|etc|mnt|srv)\/)[^`"'\n]{2,500})\1/g

// Bare absolute/tilde paths supporting ASCII AND CJK/Chinese punctuation boundaries
const ABS_OR_TILDE_PATH_RE =
  /(^|[^\w/.-])((?:~\/|\/(?:Users|home|tmp|var|opt|private|Volumes|etc|mnt|srv)\/)[^\s"'`<>()[\]{}|,;，。；：！？、（）【】《》「」『』“”‘’]+)(?=$|[\s"'`<>()[\]{}|,;，。；：！？、（）【】《》「」『』“”‘’])/g

const REL_MD_LINK_RE =
  /\[([^\]]*)\]\(([^)\s#]+)(?:#L(\d+)(?:-L?(\d+))?)?\)/g
const INLINE_BACKTICK_RE = /`([^`\n]{2,260})`/g

const FENCED_CODE_RE = /(^|\n) {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\2[ \t]*(?=\n|$)|$)/g

const TRAILING_PUNCT_RE = /[.,;:!?)'"\]}>，。；：！？、（）【】《》「」『』“”‘’]+$/
const LINE_SUFFIX_RE = /^(.*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::\d+)?)$/

const WRITE_EDIT_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'edit',
  'multiedit'
])

const APPLY_PATCH_FILE_RE = /^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+)$/gm

const NOISE_PATH_FRAGMENTS = [
  '/Applications/Orca.app/',
  '/.system_generated/',
  '/path/to/',
  '/abs/path/',
  '/absolute/path/'
]

export function cleanUserPromptText(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    return ''
  }
  let text = raw
  const extractedBlocks: string[] = []
  let match: RegExpExecArray | null
  USER_REQUEST_RE.lastIndex = 0
  while ((match = USER_REQUEST_RE.exec(raw)) !== null) {
    if (match[1].trim()) {
      extractedBlocks.push(match[1])
    }
  }
  if (extractedBlocks.length > 0) {
    text = extractedBlocks.join('\n\n')
  }

  // Strip Orca worker preamble if present, keeping the actual TASK body.
  const taskIdx = text.indexOf('=== TASK ===')
  if (taskIdx !== -1 && text.includes('You are working inside Orca, a multi-agent IDE.')) {
    text = text.slice(taskIdx + '=== TASK ==='.length)
  }

  text = text.replace(NOISE_TAG_BLOCKS_RE, '')
  text = text.replace(ORCA_LIVE_HEADER_RE, '')
  return text.trim()
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function detectGroupTranscript(
  rawText: string,
  groupDisplayName: string
): GroupTranscriptDetection {
  const cleanName = groupDisplayName.trim().replace(/^Group\s*\|\s*/i, '')
  if (!cleanName) {
    return { matched: false, botSpeaker: null }
  }
  const escaped = escapeRegExp(cleanName)
  const re = new RegExp(
    `You are responding in the shared group\\s+"(?:Group\\s*\\|\\s*)?${escaped}"(?:\\s+as\\s+"([^"]+)")?`,
    'i'
  )
  const match = re.exec(rawText)
  if (!match) {
    return { matched: false, botSpeaker: null }
  }
  return {
    matched: true,
    botSpeaker: match[1]?.trim() || null
  }
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString()
  }
  return null
}

function unwrapJsonQuotedString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  let s = raw.trim()
  if (!s) {
    return null
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(s)
      if (typeof parsed === 'string') {
        s = parsed.trim()
      }
    } catch {
      s = s.slice(1, -1).trim()
    }
  }
  if (s.startsWith('file://')) {
    s = safeDecodeUriPath(s.slice('file://'.length))
  }
  return s || null
}

function extractAttachmentPaths(obj: Record<string, unknown>): string[] {
  const out: string[] = []
  const arrays = [obj.attachments, obj.attached_files]
  for (const arr of arrays) {
    if (!Array.isArray(arr)) {
      continue
    }
    for (const item of arr) {
      if (typeof item === 'string') {
        const p = unwrapJsonQuotedString(item)
        if (p) out.push(p)
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        const p = unwrapJsonQuotedString(rec.path ?? rec.filePath ?? rec.file_path ?? rec.uri)
        if (p) out.push(p)
      }
    }
  }
  return out
}

function extractAntigravityWriteToolPaths(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) {
    return []
  }
  const paths: string[] = []
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') {
      continue
    }
    const call = tc as Record<string, unknown>
    const rawName = typeof call.name === 'string' ? call.name.trim() : ''
    const lowerName = rawName.toLowerCase().replace(/^default_api:/, '')
    if (!WRITE_EDIT_TOOL_NAMES.has(lowerName)) {
      continue
    }
    const args =
      call.args && typeof call.args === 'object'
        ? (call.args as Record<string, unknown>)
        : call.arguments && typeof call.arguments === 'object'
          ? (call.arguments as Record<string, unknown>)
          : null
    if (!args) {
      continue
    }
    const candidate = unwrapJsonQuotedString(
      args.Path ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path
    )
    if (candidate) {
      paths.push(candidate)
    }
  }
  return paths
}

function extractClaudeTextAndWritePaths(content: unknown): { text: string; toolPaths: string[] } {
  if (typeof content === 'string') {
    return { text: content, toolPaths: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', toolPaths: [] }
  }
  const parts: string[] = []
  const toolPaths: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const block = item as Record<string, unknown>
    const blockType = typeof block.type === 'string' ? block.type : ''
    if (blockType === 'text' || blockType === 'input_text' || blockType === 'output_text') {
      if (typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text)
      }
      continue
    }
    if (blockType === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name.trim().toLowerCase() : ''
      if (WRITE_EDIT_TOOL_NAMES.has(name) && block.input && typeof block.input === 'object') {
        const inp = block.input as Record<string, unknown>
        const p = unwrapJsonQuotedString(
          inp.file_path ?? inp.path ?? inp.Path ?? inp.TargetFile ?? inp.AbsolutePath
        )
        if (p) {
          toolPaths.push(p)
        }
      }
    }
  }
  return { text: parts.join('\n'), toolPaths }
}

function extractApplyPatchPaths(rawPatch: string): string[] {
  const out: string[] = []
  APPLY_PATCH_FILE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = APPLY_PATCH_FILE_RE.exec(rawPatch)) !== null) {
    const p = m[1]?.trim()
    if (p) {
      out.push(p)
    }
  }
  return out
}

export function parseTranscriptMessages(rawJsonl: string): ParsedTranscriptMessage[] {
  const messages: ParsedTranscriptMessage[] = []
  if (!rawJsonl) {
    return messages
  }

  for (const line of rawJsonl.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith('{')) {
      continue
    }
    let obj: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue
      }
      obj = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const type = typeof obj.type === 'string' ? obj.type : ''
    const ts = normalizeTimestamp(obj.created_at ?? obj.timestamp ?? obj.ts)

    // 1. Antigravity format
    if (type === 'USER_INPUT') {
      const rawContent = typeof obj.content === 'string' ? obj.content : ''
      const cleaned = cleanUserPromptText(rawContent)
      const attachPaths = extractAttachmentPaths(obj)
      if (cleaned || attachPaths.length > 0) {
        const msg: ParsedTranscriptMessage = {
          role: 'user',
          text: cleaned,
          rawUserText: rawContent,
          timestamp: ts
        }
        if (attachPaths.length > 0) {
          msg.toolFilePaths = attachPaths
        }
        messages.push(msg)
      }
      continue
    }
    if (type === 'PLANNER_RESPONSE') {
      const rawResp =
        typeof obj.content === 'string'
          ? obj.content
          : typeof obj.response === 'string'
            ? obj.response
            : typeof obj.modified_response === 'string'
              ? obj.modified_response
              : typeof obj.text === 'string'
                ? obj.text
                : ''
      const text = rawResp.trim()
      const writePaths = extractAntigravityWriteToolPaths(obj.tool_calls)
      if (text || writePaths.length > 0) {
        const msg: ParsedTranscriptMessage = {
          role: 'assistant',
          text,
          timestamp: ts
        }
        if (writePaths.length > 0) {
          msg.toolFilePaths = writePaths
        }
        messages.push(msg)
      }
      continue
    }
    if (type === 'GENERIC') {
      continue
    }

    // 2. Codex format
    if (type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>
      const pType = typeof payload.type === 'string' ? payload.type : ''
      if (pType === 'user_message' || pType === 'agent_message') {
        const rawText =
          typeof payload.message === 'string'
            ? payload.message
            : typeof payload.text === 'string'
              ? payload.text
              : ''
        const text = pType === 'user_message' ? cleanUserPromptText(rawText) : rawText.trim()
        if (text) {
          messages.push({
            role: pType === 'user_message' ? 'user' : 'assistant',
            text,
            ...(pType === 'user_message' ? { rawUserText: rawText } : {}),
            timestamp: ts
          })
        }
      }
      continue
    }
    if (type === 'response_item' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>
      const pType = typeof payload.type === 'string' ? payload.type : ''
      if (
        (pType === 'custom_tool_call' || pType === 'function_call') &&
        typeof payload.name === 'string' &&
        payload.name.toLowerCase() === 'apply_patch'
      ) {
        const patchText =
          typeof payload.input === 'string'
            ? payload.input
            : typeof payload.arguments === 'string'
              ? payload.arguments
              : ''
        const patchPaths = extractApplyPatchPaths(patchText)
        if (patchPaths.length > 0) {
          messages.push({
            role: 'assistant',
            text: '',
            timestamp: ts,
            toolFilePaths: patchPaths
          })
        }
        continue
      }
      const role = payload.role
      if (role === 'user' || role === 'assistant') {
        const { text: rawText, toolPaths } = extractClaudeTextAndWritePaths(payload.content)
        const text = role === 'user' ? cleanUserPromptText(rawText) : rawText.trim()
        if (text || toolPaths.length > 0) {
          const msg: ParsedTranscriptMessage = {
            role,
            text,
            ...(role === 'user' ? { rawUserText: rawText } : {}),
            timestamp: ts
          }
          if (toolPaths.length > 0) {
            msg.toolFilePaths = toolPaths
          }
          messages.push(msg)
        }
      }
      continue
    }

    // 3. Claude Code & generic JSONL format
    const msgObj =
      obj.message && typeof obj.message === 'object'
        ? (obj.message as Record<string, unknown>)
        : null
    const roleCandidate =
      type === 'user' || type === 'assistant'
        ? type
        : msgObj && (msgObj.role === 'user' || msgObj.role === 'assistant')
          ? msgObj.role
          : obj.role === 'user' || obj.role === 'assistant'
            ? obj.role
            : null

    if (roleCandidate === 'user' || roleCandidate === 'assistant') {
      const rawContent = msgObj ? msgObj.content : obj.content
      const { text: rawText, toolPaths } = extractClaudeTextAndWritePaths(rawContent)
      const text = roleCandidate === 'user' ? cleanUserPromptText(rawText) : rawText.trim()
      if (text || toolPaths.length > 0) {
        const msg: ParsedTranscriptMessage = {
          role: roleCandidate,
          text,
          ...(roleCandidate === 'user' ? { rawUserText: rawText } : {}),
          timestamp: ts
        }
        if (toolPaths.length > 0) {
          msg.toolFilePaths = toolPaths
        }
        messages.push(msg)
      }
    }
  }

  return messages
}

function isNoisePath(absPath: string): boolean {
  if (!absPath || absPath.includes('\0') || absPath.length > 1024) {
    return true
  }
  const normalized = absPath.replace(/\\/g, '/')
  for (const frag of NOISE_PATH_FRAGMENTS) {
    if (normalized.includes(frag)) {
      return true
    }
  }
  if (/^https?:\/\//i.test(normalized)) {
    return true
  }
  return false
}

function hasRecognizedFileExtension(
  filePath: string,
  homeDir: string,
  allowAnyExtension = false
): boolean {
  const norm = filePath.replace(/\\/g, '/')
  if (norm.endsWith('/')) {
    return false
  }
  const base = path.posix.basename(norm)
  if (!base || base === '.' || base === '..') {
    return false
  }
  if (isSensitiveCredentialPath(norm, homeDir)) {
    return true
  }
  if (allowAnyExtension) {
    // Require a file-like basename (has an extension or non-empty file name, not just root).
    return norm !== '/' && base.length > 0
  }
  const ext = path.posix.extname(base).toLowerCase()
  return Boolean(ext && base !== ext && SUPPORTED_MENTION_EXTENSIONS.has(ext))
}

function makeSnippet(text: string, index: number, matchLen: number): string {
  const radius = 56
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + matchLen + radius)
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${raw}${suffix}`.slice(0, 180)
}

function parseOptionalLineRange(candidate: string): {
  cleanPath: string
  lineStart?: number
  lineEnd?: number
} {
  const trimmed = candidate.replace(TRAILING_PUNCT_RE, '')
  const lineMatch = LINE_SUFFIX_RE.exec(trimmed)
  if (lineMatch) {
    const [, p, l1, l2, colonLine] = lineMatch
    const startNum = Number(l1 ?? colonLine)
    const endNum = l2 ? Number(l2) : undefined
    if (p && Number.isInteger(startNum) && startNum > 0) {
      return {
        cleanPath: p,
        lineStart: startNum,
        lineEnd: endNum && Number.isInteger(endNum) && endNum >= startNum ? endNum : undefined
      }
    }
  }
  return { cleanPath: trimmed }
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function extractMentionsFromText(
  text: string,
  options: {
    workspacePath: string
    homeDir?: string
    fileExistsSync?: (absPath: string) => boolean
    toolFilePaths?: readonly string[]
  }
): ExtractedMention[] {
  const homeDir = options.homeDir ?? os.homedir()
  const workspacePath = options.workspacePath.trim()
  const fileExistsSync = options.fileExistsSync ?? (() => false)

  const results: ExtractedMention[] = []
  const seenByPath = new Map<string, ExtractedMention>()

  const pushMention = (
    rawPath: string,
    absPath: string,
    snippet: string,
    opts: { lineStart?: number; lineEnd?: number; allowAnyExt?: boolean } = {}
  ): void => {
    const trimmedAbs = absPath.trim().replace(/\\/g, '/')
    if (!trimmedAbs || trimmedAbs.endsWith('/')) {
      return
    }
    const normalized = path.posix.normalize(trimmedAbs)
    if (isNoisePath(normalized)) {
      return
    }
    if (!hasRecognizedFileExtension(normalized, homeDir, Boolean(opts.allowAnyExt))) {
      return
    }
    const existing = seenByPath.get(normalized)
    if (existing) {
      if (opts.lineStart && !existing.lineStart) {
        existing.lineStart = opts.lineStart
        if (opts.lineEnd !== undefined) {
          existing.lineEnd = opts.lineEnd
        }
      }
      return
    }
    const item: ExtractedMention = {
      rawPath,
      absPath: normalized,
      snippet: snippet.slice(0, 180)
    }
    if (opts.lineStart !== undefined) {
      item.lineStart = opts.lineStart
    }
    if (opts.lineEnd !== undefined) {
      item.lineEnd = opts.lineEnd
    }
    seenByPath.set(normalized, item)
    results.push(item)
  }

  // 0. Files written/edited by agent tools or attached to USER_INPUT
  if (Array.isArray(options.toolFilePaths) && options.toolFilePaths.length > 0) {
    const normWs = workspacePath ? path.posix.normalize(workspacePath.replace(/\\/g, '/')) : ''
    for (const rawToolPath of options.toolFilePaths) {
      const cleaned = rawToolPath.trim()
      if (!cleaned) {
        continue
      }
      const expanded = expandTildePath(cleaned, homeDir)
      const resolved = expanded.startsWith('/')
        ? expanded
        : normWs
          ? path.posix.normalize(path.posix.join(normWs, expanded))
          : ''
      if (resolved && resolved.startsWith('/')) {
        pushMention(cleaned, resolved, `写入/修改文件 ${path.posix.basename(resolved)}`, {
          allowAnyExt: true
        })
      }
    }
  }

  if (!text || !text.trim()) {
    return results
  }

  // 1a. Markdown file:// links (full text, always keep explicit file:// regardless of extension)
  FILE_MD_LINK_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = FILE_MD_LINK_RE.exec(text)) !== null) {
    const decoded = safeDecodeUriPath(m[2])
    if (!decoded.startsWith('/')) {
      continue
    }
    const lineStart = m[3] ? Number(m[3]) : undefined
    const lineEnd = m[4] ? Number(m[4]) : undefined
    pushMention(decoded, decoded, makeSnippet(text, m.index, m[0].length), {
      lineStart,
      lineEnd,
      allowAnyExt: true
    })
  }

  // 1b. Bare file:///... URLs (full text, always keep regardless of extension)
  BARE_FILE_URI_RE.lastIndex = 0
  while ((m = BARE_FILE_URI_RE.exec(text)) !== null) {
    const rawUriPath = m[2].replace(TRAILING_PUNCT_RE, '')
    const decoded = safeDecodeUriPath(rawUriPath)
    if (!decoded.startsWith('/')) {
      continue
    }
    const lineStart = m[3] ? Number(m[3]) : undefined
    const lineEnd = m[4] ? Number(m[4]) : undefined
    pushMention(decoded, decoded, makeSnippet(text, m.index + m[1].length, m[0].length - m[1].length), {
      lineStart,
      lineEnd,
      allowAnyExt: true
    })
  }

  // 2a. Quoted or backticked absolute/tilde paths (preserves spaces like Application Support)
  QUOTED_PATH_RE.lastIndex = 0
  while ((m = QUOTED_PATH_RE.exec(text)) !== null) {
    const rawCandidate = m[2].trim()
    if (!rawCandidate || rawCandidate.includes('://')) {
      continue
    }
    const { cleanPath, lineStart, lineEnd } = parseOptionalLineRange(rawCandidate)
    if (!cleanPath) {
      continue
    }
    const expanded = expandTildePath(cleanPath, homeDir)
    if (!expanded.startsWith('/')) {
      continue
    }
    pushMention(cleanPath, expanded, makeSnippet(text, m.index, m[0].length), {
      lineStart,
      lineEnd
    })
  }

  // 2b. Bare absolute & tilde paths across full text (including plain fenced code blocks)
  ABS_OR_TILDE_PATH_RE.lastIndex = 0
  while ((m = ABS_OR_TILDE_PATH_RE.exec(text)) !== null) {
    const rawCandidate = m[2]
    if (!rawCandidate || rawCandidate.includes('://')) {
      continue
    }
    const { cleanPath, lineStart, lineEnd } = parseOptionalLineRange(rawCandidate)
    if (!cleanPath) {
      continue
    }
    const expanded = expandTildePath(cleanPath, homeDir)
    if (!expanded.startsWith('/')) {
      continue
    }
    pushMention(cleanPath, expanded, makeSnippet(text, m.index + m[1].length, rawCandidate.length), {
      lineStart,
      lineEnd
    })
  }

  // 3. Relative paths in Markdown links [label](rel/path.ext) or inline backticks `rel/path.ext`
  // Strip fenced code blocks ONLY for loose relative matching, and require file to exist on disk.
  if (workspacePath) {
    const prose = text.replace(FENCED_CODE_RE, '\n')
    const normWs = path.posix.normalize(workspacePath.replace(/\\/g, '/'))
    const tryRelative = (
      rawCandidate: string,
      snippet: string,
      explicitStart?: number,
      explicitEnd?: number
    ): void => {
      const trimmed = rawCandidate.trim()
      if (
        !trimmed ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('~') ||
        trimmed.startsWith('#') ||
        trimmed.includes('://') ||
        /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) ||
        trimmed.includes('\\') ||
        /\s/.test(trimmed)
      ) {
        return
      }
      const parsed = parseOptionalLineRange(trimmed)
      const cleanRel = safeDecodeUriPath(parsed.cleanPath).replace(/^\.\//, '')
      if (!cleanRel || cleanRel.startsWith('/') || cleanRel.includes('..')) {
        return
      }
      if (!hasRecognizedFileExtension(cleanRel, homeDir)) {
        return
      }
      const resolved = path.posix.normalize(path.posix.join(normWs, cleanRel))
      if (!isPathContained(normWs, resolved, '/')) {
        return
      }
      if (!fileExistsSync(resolved)) {
        return
      }
      pushMention(cleanRel, resolved, snippet, {
        lineStart: explicitStart ?? parsed.lineStart,
        lineEnd: explicitEnd ?? parsed.lineEnd
      })
    }

    REL_MD_LINK_RE.lastIndex = 0
    while ((m = REL_MD_LINK_RE.exec(prose)) !== null) {
      const dest = m[2]
      const lineStart = m[3] ? Number(m[3]) : undefined
      const lineEnd = m[4] ? Number(m[4]) : undefined
      tryRelative(dest, makeSnippet(prose, m.index, m[0].length), lineStart, lineEnd)
    }

    INLINE_BACKTICK_RE.lastIndex = 0
    while ((m = INLINE_BACKTICK_RE.exec(prose)) !== null) {
      tryRelative(m[1], makeSnippet(prose, m.index, m[0].length))
    }
  }

  return results
}

const BARE_HTTP_URL_RE =
  /https?:\/\/[^\s"'`<>[\]{}|,;，。；：！？、（）【】《》「」『』“”‘’\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/gi

const URL_TRAILING_STRIP_RE = /[.,;:!?'"`\]}>，。；：！？、（）【】《》「」『』“”‘’]+$/

function trimBareUrlCandidate(raw: string): string {
  let s = raw
  while (s.length > 0) {
    const stripped = s.replace(URL_TRAILING_STRIP_RE, '')
    if (stripped !== s) {
      s = stripped
      continue
    }
    if (s.endsWith(')')) {
      let opens = 0
      let closes = 0
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === '(') opens += 1
        else if (s[i] === ')') closes += 1
      }
      if (closes > opens) {
        s = s.slice(0, -1)
        continue
      }
    }
    break
  }
  return s
}

export function extractUrlsFromText(text: string): ExtractedUrlMention[] {
  if (!text || !text.trim()) {
    return []
  }

  // Skip multi-line fenced code blocks to avoid SVG namespaces, fixtures, and curl boilerplate.
  const prose = text.replace(FENCED_CODE_RE, '\n')
  if (!/https?:\/\//i.test(prose)) {
    return []
  }

  const results: ExtractedUrlMention[] = []
  const seenByUrl = new Map<string, ExtractedUrlMention>()
  const mdLinkSpans: Array<[number, number]> = []

  const pushUrl = (rawUrl: string, snippet: string, rawLabel?: string): void => {
    const normalized = normalizeHttpUrl(rawUrl, { filterNoise: true })
    if (!normalized) {
      return
    }
    const cleanLabel = rawLabel ? cleanReadableUrlLabel(rawLabel, normalized) : null
    const existing = seenByUrl.get(normalized)
    if (existing) {
      if (cleanLabel && !existing.label) {
        existing.label = cleanLabel
      }
      return
    }
    const item: ExtractedUrlMention = {
      rawUrl,
      normalizedUrl: normalized,
      snippet: snippet.slice(0, 180)
    }
    if (cleanLabel) {
      item.label = cleanLabel
    }
    seenByUrl.set(normalized, item)
    results.push(item)
  }

  // 1. Markdown links: [label](http://...) / [label](https://...) with balanced parentheses support.
  let i = 0
  while (i < prose.length) {
    const openBracket = prose.indexOf('[', i)
    if (openBracket === -1) {
      break
    }
    // Skip image embeds ![alt](...) if the URL is an image embed? Keep or extract? Regular links start at '[';
    // avoid crossing newlines inside link label.
    const closeBracket = prose.indexOf(']', openBracket + 1)
    if (closeBracket === -1 || closeBracket - openBracket > 200) {
      i = openBracket + 1
      continue
    }
    const labelText = prose.slice(openBracket + 1, closeBracket)
    if (labelText.includes('\n') || labelText.includes('[')) {
      i = openBracket + 1
      continue
    }
    if (prose[closeBracket + 1] !== '(') {
      i = closeBracket + 1
      continue
    }
    const urlStart = closeBracket + 2
    const prefix = prose.slice(urlStart, urlStart + 8).toLowerCase()
    if (!prefix.startsWith('http://') && !prefix.startsWith('https://')) {
      i = closeBracket + 2
      continue
    }

    let depth = 1
    let pos = urlStart
    let validEnd = -1
    while (pos < prose.length && pos - urlStart <= 2050) {
      const ch = prose[pos]
      if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
        break
      }
      if (ch === '(') {
        depth += 1
      } else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          validEnd = pos
          break
        }
      }
      pos += 1
    }

    if (validEnd > urlStart) {
      const rawUrl = prose.slice(urlStart, validEnd)
      const fullLen = validEnd + 1 - openBracket
      mdLinkSpans.push([openBracket, validEnd + 1])
      pushUrl(rawUrl, makeSnippet(prose, openBracket, fullLen), labelText)
      i = validEnd + 1
    } else {
      i = urlStart
    }
  }

  const isInsideMdLink = (idx: number): boolean => {
    for (const [s, e] of mdLinkSpans) {
      if (idx >= s && idx < e) {
        return true
      }
    }
    return false
  }

  // 2. Bare http:// and https:// URLs in prose and inline code (`https://...`)
  BARE_HTTP_URL_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BARE_HTTP_URL_RE.exec(prose)) !== null) {
    if (isInsideMdLink(m.index)) {
      continue
    }
    if (m.index > 0 && /[A-Za-z0-9_]/.test(prose[m.index - 1])) {
      continue
    }
    const nextChar = prose[m.index + m[0].length] ?? ''
    if (nextChar === '<' || nextChar === '{') {
      continue
    }
    const candidate = trimBareUrlCandidate(m[0])
    if (!candidate) {
      continue
    }
    pushUrl(candidate, makeSnippet(prose, m.index, candidate.length))
  }

  return results
}
