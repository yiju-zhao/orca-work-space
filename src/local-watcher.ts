import fs from 'node:fs'
import { isSkippedName } from './path-safety'

export type LocalWatcherHandle = {
  dispose(): void
}

function shouldIgnoreFileName(fileName: string | Buffer | null): boolean {
  if (!fileName) {
    return false
  }
  const text = typeof fileName === 'string' ? fileName : fileName.toString('utf8')
  const segments = text.replace(/\\/g, '/').split('/').filter(Boolean)
  return segments.some((seg) => isSkippedName(seg))
}

export function createLocalWatcher(
  rootPath: string,
  onChange: () => void,
  options: { debounceMs?: number; onError?: (err: unknown) => void } = {}
): LocalWatcherHandle {
  const debounceMs = options.debounceMs ?? 250
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let watcher: fs.FSWatcher | null = null

  const scheduleNotify = (fileName: string | Buffer | null): void => {
    if (disposed || shouldIgnoreFileName(fileName)) {
      return
    }
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      timer = null
      if (!disposed) {
        onChange()
      }
    }, debounceMs)
  }

  try {
    watcher = fs.watch(rootPath, { recursive: true }, (_eventType, fileName) => {
      scheduleNotify(fileName)
    })
  } catch {
    try {
      watcher = fs.watch(rootPath, (_eventType, fileName) => {
        scheduleNotify(fileName)
      })
    } catch (err) {
      options.onError?.(err)
      watcher = null
    }
  }

  if (watcher) {
    watcher.on('error', (err) => {
      options.onError?.(err)
    })
  }

  return {
    dispose() {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (watcher) {
        try {
          watcher.close()
        } catch {
          // Ignore close errors during teardown.
        }
        watcher = null
      }
    }
  }
}

export function createMultiFileWatcher(
  filePaths: readonly string[],
  onChange: () => void,
  options: { debounceMs?: number; onError?: (err: unknown) => void } = {}
): LocalWatcherHandle {
  const debounceMs = options.debounceMs ?? 500
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const watchers: fs.FSWatcher[] = []

  const schedule = (): void => {
    if (disposed) {
      return
    }
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      timer = null
      if (!disposed) {
        onChange()
      }
    }, debounceMs)
  }

  const uniquePaths = Array.from(new Set(filePaths.filter(Boolean))).slice(0, 12)
  for (const target of uniquePaths) {
    try {
      const w = fs.watch(target, () => schedule())
      w.on('error', (err) => options.onError?.(err))
      watchers.push(w)
    } catch {
      // Ignore individual files that cannot be watched.
    }
  }

  return {
    dispose() {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      for (const w of watchers.splice(0)) {
        try {
          w.close()
        } catch {
          // Ignore close errors during teardown.
        }
      }
    }
  }
}
