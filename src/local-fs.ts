import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MAX_TEXT_BYTES,
  createPluginError,
  isPathContained,
  isSensitiveCredentialPath,
  validateRelPath
} from './path-safety'
import type { CreateNoteInput, CreateNoteResult } from './protocol'

export function computeSha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

async function resolveRealRoot(rootPath: string): Promise<string> {
  try {
    const realRoot = await fs.realpath(rootPath)
    const st = await fs.stat(realRoot)
    if (!st.isDirectory()) {
      throw createPluginError('unavailable', 'Workspace path is not a directory.')
    }
    return realRoot
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'unavailable') {
      throw err
    }
    throw createPluginError('unavailable', 'Workspace directory is not accessible.')
  }
}

export async function createLocalWorkspaceNote(
  rootPath: string,
  input: CreateNoteInput,
  homeDir: string = os.homedir()
): Promise<CreateNoteResult> {
  const content = typeof input.content === 'string' ? input.content : ''
  if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) {
    throw createPluginError(
      'too_large',
      `Note content exceeds maximum size (${Math.round(MAX_TEXT_BYTES / 1024)} KiB).`
    )
  }

  const { relPath, segments } = validateRelPath(input.relPath, {
    requireAllowedExt: true,
    markdownOnly: true
  })

  const realRoot = await resolveRealRoot(rootPath)
  let current = realRoot
  let deepestExisting = realRoot

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    const isLast = i === segments.length - 1
    current = path.join(current, seg)
    try {
      const lst = await fs.lstat(current)
      if (lst.isSymbolicLink()) {
        throw createPluginError('not_permitted', 'Refusing to write through a symbolic link.')
      }
      if (!isLast && !lst.isDirectory()) {
        throw createPluginError('invalid_params', `Parent path "${segments.slice(0, i + 1).join('/')}" is not a directory.`)
      }
      if (isLast && !lst.isFile()) {
        throw createPluginError('invalid_params', `Target "${relPath}" is not a regular file.`)
      }
      deepestExisting = current
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        break
      }
      throw err
    }
  }

  const realExisting = await fs.realpath(deepestExisting)
  if (!isPathContained(realRoot, realExisting, path.sep)) {
    throw createPluginError('not_permitted', 'Note target escapes the active workspace.')
  }

  const targetPath = path.join(realRoot, ...segments)
  if (!isPathContained(realRoot, targetPath, path.sep) || isSensitiveCredentialPath(targetPath, homeDir)) {
    throw createPluginError('not_permitted', 'Note target is not permitted.')
  }

  try {
    const existingLstat = await fs.lstat(targetPath)
    if (existingLstat.isSymbolicLink()) {
      throw createPluginError('not_permitted', 'Refusing to write through a symbolic link.')
    }
    const existingBuf = await fs.readFile(targetPath)
    const currentContent = existingBuf.length <= MAX_TEXT_BYTES ? existingBuf.toString('utf8') : undefined
    return {
      ok: false,
      conflict: true,
      filePath: targetPath,
      relPath,
      currentMtimeMs: existingLstat.mtimeMs,
      currentHash: computeSha256(existingBuf),
      ...(currentContent !== undefined ? { currentContent } : {}),
      message: `File "${relPath}" already exists.`
    }
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw err
    }
  }

  const parentDir = path.dirname(targetPath)
  await fs.mkdir(parentDir, { recursive: true })
  const realParent = await fs.realpath(parentDir)
  if (!isPathContained(realRoot, realParent, path.sep)) {
    throw createPluginError('not_permitted', 'Parent directory escapes the active workspace.')
  }

  await fs.writeFile(targetPath, content, 'utf8')
  const st = await fs.stat(targetPath)
  return {
    ok: true,
    filePath: targetPath,
    relPath,
    size: st.size,
    mtimeMs: st.mtimeMs,
    hash: computeSha256(content)
  }
}
