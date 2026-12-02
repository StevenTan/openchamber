import { z } from 'zod'
import type { DirectoryAvailability } from './runtime'
import { runtimeFetch } from '../runtime-fetch'
import { getRuntimeKey } from '../runtime-switch'
import { normalizePath } from '../pathNormalization'
import { parseFilesystemErrorReason } from '../api/files-errors'

export const directoryStatsSchema = z.object({
  results: z.array(z.object({
    path: z.string(),
    isDirectory: z.boolean().optional(),
    reason: z.string().optional(),
    realPath: z.string().optional(),
  })).optional(),
})

const DIRECTORY_AVAILABILITY_BATCH_WINDOW_MS = 15
export const DIRECTORY_AVAILABILITY_BATCH_MAX_PATHS = 200

let pendingDirectoryAvailability: {
  runtimeKey: string
  waiters: Map<string, Array<(value: DirectoryAvailability) => void>>
  timer: ReturnType<typeof setTimeout> | null
} | null = null

const flushDirectoryAvailability = async (): Promise<void> => {
  const batch = pendingDirectoryAvailability
  pendingDirectoryAvailability = null
  if (!batch) return

  if (batch.runtimeKey !== getRuntimeKey()) {
    for (const waiters of batch.waiters.values()) {
      for (const resolve of waiters) resolve("unknown")
    }
    return
  }

  const paths = [...batch.waiters.keys()]
  const chunks: string[][] = []
  for (let index = 0; index < paths.length; index += DIRECTORY_AVAILABILITY_BATCH_MAX_PATHS) {
    chunks.push(paths.slice(index, index + DIRECTORY_AVAILABILITY_BATCH_MAX_PATHS))
  }

  const results = new Map<string, DirectoryAvailability>()
  await Promise.all(chunks.map(async (chunk) => {
    try {
      const response = await runtimeFetch("/api/fs/directory-stats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: chunk }),
      })
      const body = directoryStatsSchema.safeParse(await response.json().catch(() => null)).data
      for (const entry of body?.results ?? []) {
        if (entry.isDirectory === true) {
          results.set(entry.path, "available")
          continue
        }
        const reason = parseFilesystemErrorReason(entry.reason)
        results.set(entry.path, reason === "not-found" || reason === "not-directory" ? "missing" : "unknown")
      }
    } catch {
      // Transport failure: this chunk's waiters stay `unknown`, matching the single probe.
    }
  }))

  for (const [directory, waiters] of batch.waiters) {
    const value = results.get(directory) ?? "unknown"
    for (const resolve of waiters) resolve(value)
  }
}

const readDirectoryAvailability = (normalized: string): Promise<DirectoryAvailability> => {
  if (!pendingDirectoryAvailability) {
    pendingDirectoryAvailability = { runtimeKey: getRuntimeKey(), waiters: new Map(), timer: null }
  }
  const batch = pendingDirectoryAvailability
  return new Promise<DirectoryAvailability>((resolve) => {
    const waiters = batch.waiters.get(normalized) ?? []
    waiters.push(resolve)
    batch.waiters.set(normalized, waiters)
    if (batch.timer === null) {
      batch.timer = setTimeout(() => {
        void flushDirectoryAvailability()
      }, DIRECTORY_AVAILABILITY_BATCH_WINDOW_MS)
    }
  })
}

export const getDirectoryAvailability = async (directory: string): Promise<DirectoryAvailability> => {
  const normalized = normalizePath(directory)
  return normalized ? readDirectoryAvailability(normalized) : "unknown"
}
