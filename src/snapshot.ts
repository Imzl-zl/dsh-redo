/**
 * Content-addressed file snapshots for one rewind.
 *
 * The Session log can retract a message, but it says nothing about the files
 * that message produced. A rewind that only edits the conversation therefore
 * leaves the workspace describing work the model no longer remembers. This
 * module keeps the other half: the bytes each file held before the Turn that is
 * about to be retracted touched it.
 *
 * Storage is content-addressed by SHA-256, so a file edited five times in one
 * Turn costs one entry per distinct content and a rename costs nothing. Copies
 * live under `$DSH_HOME/redo/snapshots`, **not** a temporary directory: the
 * official `workspace-changes` recorder keeps its captures in `tmpdir()` and
 * loses them when the Host exits, which is fine for a diff card and useless for
 * a restore the user expects to work tomorrow.
 *
 * Nothing here decides *which* paths belong to a Turn. The recorder is called
 * from the `fs/*-intent` waterfalls, which fire immediately before a write, so
 * it captures what the tool is about to change and nothing else.
 *
 * @module dsh-redo/snapshot
 */

import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Bytes read in one probe: enough for git's own binary heuristic. */
const BINARY_PROBE_BYTES = 8000

/**
 * What one path held before a Turn touched it.
 *
 * `absent` is a real value, not a missing entry: restoring it means deleting the
 * file the Turn created, which is the difference between "put the old bytes
 * back" and "undo the write".
 */
export type SnapshotSide =
  /** No file existed at the path. */
  | { readonly kind: 'absent' }
  /** Content was altered by the configured mode mask, so the bytes cannot be restored. */
  | { readonly kind: 'masked'; readonly reason: 'large' | 'irregular' }
  /** A stored copy, named by the SHA-256 of its bytes. */
  | { readonly kind: 'file'; readonly digest: string; readonly size: number; readonly binary: boolean }

/** One path as a Turn's snapshot recorded it. */
export interface SnapshotEntry {
  /** Absolute process path the file lived at, canonicalized when captured. */
  readonly path: string
  /** What the path held before the Turn's first write to it. */
  readonly side: SnapshotSide
  /** Unix epoch milliseconds of the capture. */
  readonly at: number
}

/** Every path one rewind would touch. */
export interface TurnSnapshot {
  /** Session the Turn belongs to. */
  readonly sessionId: string
  /** Turn number the snapshot belongs to. */
  readonly turn: number
  /** Captured paths in capture order. */
  readonly entries: readonly SnapshotEntry[]
}

/** Why a path could not be captured, carried into the restore report. */
export type CaptureRefusal = 'large' | 'irregular'

/** Outcome of capturing one path. */
export type CaptureOutcome =
  | { readonly ok: true; readonly side: SnapshotSide }
  | { readonly ok: false; readonly reason: CaptureRefusal }

/**
 * The store's fixed facts: where copies live and how large one may be.
 *
 * `maxBytes` bounds a single copy. A file past it is captured as `masked`
 * rather than skipped, so the restore can tell the user exactly which file it
 * left alone instead of silently under-restoring.
 */
export interface StoreConfig {
  /** Root directory holding the `objects/` and per-Session index files. */
  readonly root: string
  /** Inclusive byte cap on one stored copy. */
  readonly maxBytes: number
}

/**
 * Whether a filesystem error names a missing path.
 * @param error - the thrown value.
 * @returns true for `ENOENT`.
 */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Whether bytes look binary: a NUL byte in the head, the check git uses.
 * @param bytes - the file's bytes.
 * @returns true when the content is binary.
 */
function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)
}

/**
 * Capture one path's current content into the store.
 *
 * The file is read through a handle opened once, so a concurrent rename cannot
 * make the size probe and the read disagree. The size only hints at the initial
 * allocation; reads and buffer growth are bounded by `maxBytes + 1`, including
 * when the file grows past the cap during capture.
 *
 * @param absolute - absolute path to capture.
 * @param config - store root and byte cap.
 * @returns the captured side, or a refusal the caller records as `masked`.
 * @throws when the path cannot be read for a reason other than absence, or a
 *   copy cannot be written.
 */
export async function capturePath(absolute: string, config: StoreConfig): Promise<CaptureOutcome> {
  let handle
  try {
    handle = await open(absolute, 'r')
  } catch (error: unknown) {
    if (isMissing(error)) return { ok: true, side: { kind: 'absent' } }
    throw error
  }
  let bytes: Buffer
  try {
    // A directory, socket, or device is not a file this store can represent.
    const stat = await handle.stat()
    if (!stat.isFile()) return { ok: false, reason: 'irregular' }
    const limit = config.maxBytes + 1
    // Note: .agents/notes/implemented/2026-12-10-performance-without-semantic-loss.md
    // Size is only an allocation hint: EOF and the extra byte decide the result.
    let probe = Buffer.allocUnsafe(Math.min(stat.size + 1, limit))
    let length = 0
    while (length < limit) {
      if (length === probe.length) {
        const grown = Buffer.allocUnsafe(Math.min(probe.length * 2, limit))
        probe.copy(grown, 0, 0, length)
        probe = grown
      }
      const { bytesRead } = await handle.read(probe, length, probe.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > config.maxBytes) return { ok: false, reason: 'large' }
    bytes = probe.subarray(0, length)
  } finally {
    await handle.close()
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  const file = join(config.root, 'objects', digest)
  await mkdir(join(config.root, 'objects'), { recursive: true })
  // Identical content shares one copy: `wx` keeps an existing one as is.
  await writeFile(file, bytes, { flag: 'wx' }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error
  })
  return { ok: true, side: { kind: 'file', digest, size: bytes.byteLength, binary: isBinary(bytes) } }
}

/**
 * Read one stored copy back.
 * @param side - a `file` side produced by {@link capturePath}.
 * @param config - store root.
 * @returns the exact bytes.
 * @throws when the copy is gone, which a retention sweep can cause.
 */
export async function readCopy(
  side: Extract<SnapshotSide, { kind: 'file' }>,
  config: StoreConfig,
): Promise<Buffer> {
  return await readFile(join(config.root, 'objects', side.digest))
}

/** Whether one side carries restorable bytes. */
export function isRestorable(side: SnapshotSide): boolean {
  return side.kind === 'absent' || side.kind === 'file'
}

/**
 * Drop stored copies no side in `keep` references.
 *
 * Retention is reference-counted rather than time-based on purpose: a snapshot
 * is the only thing that makes a rewind safe, so deleting one because it is old
 * turns a working button into a failure. The caller decides which sessions to
 * keep and calls this with every digest still referenced.
 *
 * @param config - store root.
 * @param keep - digests that remain reachable.
 * @returns the number of removed copies.
 */
export async function sweepObjects(config: StoreConfig, keep: ReadonlySet<string>): Promise<number> {
  const directory = join(config.root, 'objects')
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error: unknown) {
    if (isMissing(error)) return 0
    throw error
  }
  let removed = 0
  for (const name of names) {
    if (keep.has(name)) continue
    await rm(join(directory, name), { force: true })
    removed += 1
  }
  return removed
}



