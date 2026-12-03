/**
 * Put a workspace back to what a Turn's snapshot recorded.
 *
 * Restoring is the one destructive thing this plugin does, so the rules are
 * explicit and reported rather than applied silently:
 *
 * - A path the Turn **created** is deleted; a path it **edited** gets its
 *   captured bytes back; a path it **deleted** is recreated.
 * - A masked side (too large, or not a regular file) is left alone and named in
 *   the report. Restoring half of a file would be worse than restoring none.
 * - A path that is currently a symlink is skipped and named. Writing through a
 *   symlink rewrites the link's target, which is not the file the snapshot
 *   describes; the same reason Claude Code reports `skipped N files`.
 * - A file the user changed **after** the Turn is a conflict. The caller decides
 *   whether to overwrite it; this module only reports the choice it was given.
 *
 * The report is the contract: every path that was not restored appears in it
 * with a reason, so the UI can state what actually happened instead of claiming
 * a clean rewind.
 *
 * @module dsh-redo/restore
 */

import { lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { StoredSnapshot } from './record.ts'
import { readCopy, type SnapshotSide, type StoreConfig } from './snapshot.ts'

/** Why one path was left as it is. */
export type SkipReason =
  /** The snapshot did not hold restorable bytes (oversized or irregular file). */
  | 'masked'
  /** The path is a symlink now; writing through it would hit another file. */
  | 'symlink'
  /** The stored copy is gone, which a retention sweep can cause. */
  | 'missing-copy'
  /** The file changed after the Turn and the caller did not allow overwriting. */
  | 'conflict'
  /** Writing or deleting failed; `detail` carries the message. */
  | 'failed'

/** One path the restore did not put back. */
export interface SkippedPath {
  /** Absolute path as the snapshot recorded it. */
  readonly path: string
  readonly reason: SkipReason
  /** Error text for `failed`, otherwise a short explanation. */
  readonly detail?: string
}

/** What one restore did. */
export interface RestoreReport {
  /** The Turn whose state was restored to. */
  readonly turn: number
  /** Paths rewritten with their captured bytes. */
  readonly restored: readonly string[]
  /** Paths deleted because the Turn created them. */
  readonly removed: readonly string[]
  /** Paths left as they are, each with its reason. */
  readonly skipped: readonly SkippedPath[]
}

/** How a restore resolves files that changed after the Turn. */
export interface RestoreOptions {
  /** Store root and copy cap. */
  readonly config: StoreConfig
  /** Replace a file whose current bytes differ from the snapshot's. */
  readonly overwrite: boolean
  /** Cancellation, checked between paths. */
  readonly signal?: AbortSignal | undefined
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Whether the path exists as a symbolic link.
 * @param path - absolute path.
 * @returns true when `lstat` reports a link.
 */
async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch (error: unknown) {
    if (isMissing(error)) return false
    throw error
  }
}

/**
 * Compare the file's current bytes with the captured ones.
 * @param path - absolute path.
 * @param expected - the captured bytes.
 * @returns true when the file is absent or holds exactly `expected`.
 */
async function matches(path: string, expected: Buffer): Promise<boolean> {
  try {
    const current = await readFile(path)
    return current.equals(expected)
  } catch (error: unknown) {
    if (isMissing(error)) return false
    throw error
  }
}

/**
 * Restore one snapshot's paths.
 *
 * Paths are handled independently: one failure is reported and the rest still
 * run, because a partial restore the user can see beats an abort that leaves the
 * workspace in neither state.
 *
 * @param snapshot - the Turn state to restore to.
 * @param options - store, conflict policy, and cancellation.
 * @returns what was restored, removed, and skipped.
 */
export async function restoreSnapshot(snapshot: StoredSnapshot, options: RestoreOptions): Promise<RestoreReport> {
  const restored: string[] = []
  const removed: string[] = []
  const skipped: SkippedPath[] = []

  for (const entry of snapshot.entries) {
    options.signal?.throwIfAborted()
    const { path, side } = entry
    if (side.kind === 'masked') {
      skipped.push({ path, reason: 'masked', detail: side.reason })
      continue
    }
    try {
      if (await isSymlink(path)) {
        skipped.push({ path, reason: 'symlink' })
        continue
      }
      if (side.kind === 'absent') {
        // The Turn created this file; undoing it means removing it.
        try {
          await stat(path)
        } catch (error: unknown) {
          if (isMissing(error)) continue
          throw error
        }
        await rm(path, { force: true })
        removed.push(path)
        continue
      }
      const bytes = await readCopy(side, options.config).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        throw error
      })
      if (bytes === undefined) {
        skipped.push({ path, reason: 'missing-copy' })
        continue
      }
      if (!options.overwrite && !(await matches(path, bytes))) {
        // Either the file is gone or the user edited it after the Turn; both are
        // conflicts the caller must confirm before this rewrite happens.
        if (!(await existsAt(path))) {
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, bytes)
          restored.push(path)
          continue
        }
        skipped.push({ path, reason: 'conflict' })
        continue
      }
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes)
      restored.push(path)
    } catch (error: unknown) {
      skipped.push({ path, reason: 'failed', detail: error instanceof Error ? error.message : String(error) })
    }
  }

  return { turn: snapshot.turn, restored, removed, skipped }
}

/**
 * Whether a path exists at all.
 * @param path - absolute path.
 * @returns true when the path resolves.
 */
async function existsAt(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error: unknown) {
    if (isMissing(error)) return false
    throw error
  }
}
