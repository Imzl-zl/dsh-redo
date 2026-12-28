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
import { open, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { isDigest, OBJECTS_DIRECTORY, objectRelativePath, type SnapshotSide } from './index-format.ts'

export type { SnapshotEntry, SnapshotSide } from './index-format.ts'

/** Bytes read in one probe: enough for git's own binary heuristic. */
const BINARY_PROBE_BYTES = 8000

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
 * In-process store locks, keyed by resolved root.
 *
 * A sweep decides what to delete from the object directory, while a Turn that
 * is still running publishes new objects and indexes. Deleting between an
 * object's write and the index that names it would leave an index pointing at
 * bytes this process just stored, so the two sides take this lock: object
 * writes and index publication serialize with the sweep's keep-then-delete
 * phase, and the sweep asks for the live protection set *inside* it. That
 * closes the in-process window entirely; a second Host process sharing the same
 * home is **not** covered (there is no cross-process lock here).
 *
 * The lock is not re-entrant. Internal helpers that already hold it must call
 * their unlocked variants.
 */
const storeLocks = new Map<string, Promise<void>>()

/**
 * Run one store mutation with exclusive access to that store's root.
 * @param config - store root.
 * @param task - the mutation. It must not call this function again for the same root.
 * @returns the task's value.
 */
export async function withStoreLock<T>(config: StoreConfig, task: () => Promise<T>): Promise<T> {
  const key = resolve(config.root)
  const previous = storeLocks.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const mine = new Promise<void>((settle) => { release = settle })
  storeLocks.set(key, mine)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (storeLocks.get(key) === mine) storeLocks.delete(key)
  }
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
 * @param reserve - called synchronously with the content digest once the bytes
 *   are known and before the copy is written. A live capture uses this to
 *   register the digest it is about to publish, so a sweep that runs before the
 *   Turn's index exists cannot treat the copy as unreferenced.
 * @returns the captured side, or a refusal the caller records as `masked`.
 * @throws when the path cannot be read for a reason other than absence, or a
 *   copy cannot be written.
 */
export async function capturePath(
  absolute: string,
  config: StoreConfig,
  reserve?: (digest: string) => void,
): Promise<CaptureOutcome> {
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
    // Note: docs/adr/0001-performance-without-semantic-loss.md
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
  // Register the digest before the write: from here on the caller's live set
  // protects the copy, and a concurrent sweep keeps it instead of treating the
  // not-yet-written object as garbage.
  reserve?.(digest)
  const file = join(config.root, ...objectRelativePath(digest).split('/'))
  await withStoreLock(config, async () => {
    await mkdir(join(config.root, OBJECTS_DIRECTORY), { recursive: true })
    // Identical content shares one copy: `wx` keeps an existing one as is.
    await writeFile(file, bytes, { flag: 'wx' }).catch((error: unknown) => {
      if ((error as { code?: unknown }).code !== 'EEXIST') throw error
    })
  })
  return { ok: true, side: { kind: 'file', digest, size: bytes.byteLength, binary: isBinary(bytes) } }
}

/**
 * A stored copy that cannot be handed back as the bytes the index describes.
 *
 * The restore reports this instead of writing the bytes: a copy whose size or
 * hash disagrees with its index is not the file the Turn saw, and putting it back
 * would silently rewrite the workspace with something that never existed there.
 */
export class CopyIntegrityError extends Error {
  /**
   * @param message - what disagreed, in terms a user can act on.
   */
  constructor(message: string) {
    super(message)
    this.name = 'CopyIntegrityError'
  }
}

/** The content identity of one file read back through a single handle. */
export interface FileDigest {
  readonly digest: string
  readonly size: number
  readonly binary: boolean
}

/** Outcome of reading a file back to prove what it holds now. */
export type DigestOutcome =
  | { readonly ok: true; readonly digest: FileDigest }
  /** The file is past the copy cap, or did not hold still while it was read. */
  | { readonly ok: false; readonly reason: 'large' | 'unstable' }

/**
 * Hash one regular file through a single handle, bounded by `maxBytes`.
 *
 * The handle is stat-ed before and after the read: a file that grew, shrank, or
 * was replaced while it was being hashed is reported as unstable instead of
 * yielding a digest of bytes that never existed together. The digest is of the
 * bytes only; binding it to a provider's version token is the caller's job.
 *
 * @param absolute - absolute path to read.
 * @param maxBytes - inclusive size cap.
 * @returns the digest, or why it could not be proven.
 * @throws when the path cannot be opened for a reason other than absence.
 */
export async function digestFile(absolute: string, maxBytes: number): Promise<DigestOutcome> {
  let handle
  try {
    handle = await open(absolute, 'r')
  } catch (error: unknown) {
    if (isMissing(error)) return { ok: false, reason: 'unstable' }
    throw error
  }
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1) return { ok: false, reason: 'unstable' }
    if (before.size > maxBytes) return { ok: false, reason: 'large' }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(before.size, 1), 64 * 1024))
    let offset = 0
    let binary = false
    while (offset < before.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset)
      if (bytesRead === 0) return { ok: false, reason: 'unstable' }
      if (offset < BINARY_PROBE_BYTES) {
        const probe = buffer.subarray(0, Math.min(bytesRead, BINARY_PROBE_BYTES - offset))
        if (probe.includes(0)) binary = true
      }
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1
      || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      return { ok: false, reason: 'unstable' }
    }
    return { ok: true, digest: { digest: hash.digest('hex'), size: before.size, binary } }
  } finally {
    await handle.close()
  }
}

/**
 * Read one stored copy back, verifying that it is what the index says.
 *
 * Content addressing is the whole safety argument of this store, so the address
 * is treated as a claim to check rather than a path to concatenate: a digest
 * that is not 64 lowercase hex characters would name a file outside `objects/`,
 * and a copy that no longer hashes to its name is either corrupt or from another
 * store. Both are reported; neither is returned.
 *
 * The size comes from the index, so the read is bounded by it — a copy that grew
 * cannot make this allocate more than the index announced, and a copy that shrank
 * fails on size before the hash is computed.
 *
 * @param side - a `file` side produced by {@link capturePath}.
 * @param config - store root and the copy cap.
 * @returns the exact bytes.
 * @throws {CopyIntegrityError} when the address, size, or content disagrees.
 * @throws an `ENOENT` error when the copy is gone, which a retention sweep can cause.
 */
export async function readCopy(
  side: Extract<SnapshotSide, { kind: 'file' }>,
  config: StoreConfig,
): Promise<Buffer> {
  if (!isDigest(side.digest)) {
    throw new CopyIntegrityError(`redo: the index names "${side.digest}", which is not a SHA-256 address`)
  }
  if (side.size > config.maxBytes) {
    throw new CopyIntegrityError(
      `redo: the index names a ${String(side.size)}-byte copy, above this store's ${String(config.maxBytes)}-byte cap`,
    )
  }
  const file = join(config.root, ...objectRelativePath(side.digest).split('/'))
  const handle = await open(file, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new CopyIntegrityError(`redo: ${side.digest} is not a regular file`)
    if (info.size !== side.size) {
      throw new CopyIntegrityError(
        `redo: the stored copy ${side.digest} is ${String(info.size)} bytes but the index says ${String(side.size)}`,
      )
    }
    const bytes = Buffer.alloc(side.size)
    let read = 0
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    if (read !== bytes.length) {
      throw new CopyIntegrityError(`redo: the stored copy ${side.digest} ended after ${String(read)} of ${String(bytes.length)} bytes`)
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== side.digest) {
      throw new CopyIntegrityError(`redo: the stored copy ${side.digest} hashes to ${digest}`)
    }
    return bytes
  } finally {
    await handle.close()
  }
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
  const directory = join(config.root, OBJECTS_DIRECTORY)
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



