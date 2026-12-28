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
 * - A path whose **directory chain** is not the one the plan inspected is
 *   skipped. Checking only the last component is not enough: replacing a parent
 *   directory with a junction or symlink makes the same nominal path resolve
 *   into an unrelated file, and a restore that wrote through it would overwrite
 *   data the user never asked about.
 * - A path is only put back when its **current** content is the post-Turn state
 *   the store proved (or it is already at the captured pre-state). Anything
 *   else — a later edit, a file whose post-state was never proven — is a
 *   conflict and is left alone. A change between planning and applying always
 *   invalidates the affected entry.
 *
 * **Deciding and doing are separate steps.** {@link planRestore} answers "what
 * would this restore do" without writing, and {@link applyRestorePlan} carries
 * out exactly that answer. The path identity a decision was based on travels in
 * the plan, and the apply step re-verifies it immediately before the write or
 * delete. Node has no `openat`, so the re-verification and the write cannot be
 * one atomic operation: a replacement that lands inside that window is a
 * residual race this module states rather than hides.
 *
 * The report is the contract: every path that was not restored appears in it
 * with a reason, so the UI can state what actually happened instead of claiming
 * a clean rewind.
 *
 * @module dsh-redo/restore
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'

import {
  trustedAfter, type AfterUnknownReason, type RangeIntegrity, type SnapshotEntry, type SnapshotSide,
  type StoredSnapshot, type UnrestorableWrite,
} from './index-format.ts'
import { CopyIntegrityError, readCopy, type StoreConfig } from './snapshot.ts'

/** Why one path was left as it is. */
export type SkipReason =
  /** The snapshot did not hold restorable bytes (oversized or irregular file). */
  | 'masked'
  /** A component of the path is a symlink or junction now, so a write would land elsewhere. */
  | 'symlink'
  /** The stored copy is gone, which a retention sweep can cause. */
  | 'missing-copy'
  /** The stored copy exists but is not the bytes its index names. */
  | 'bad-copy'
  /** The path or one of its directories was replaced after the plan. */
  | 'conflict'
  /** The Turn wrote it on a non-local execution host, whose files this store cannot read. */
  | 'exec-host'
  /**
   * The Turn's post-write state was never proven (old index, no attributable
   * observation, a changed file, a failed tool), so the current content cannot
   * be attributed to this Turn and must not be overwritten.
   */
  | 'unverified'
  /** Reading, writing, or deleting failed; `detail` carries the message. */
  | 'failed'

/** One path the restore did not put back. */
export interface SkippedPath {
  /** Absolute path as the snapshot recorded it. */
  readonly path: string
  readonly reason: SkipReason
  /** Error text for `failed`, otherwise a short explanation. */
  readonly detail?: string
}

/** A side that carries something the restore can act on: bytes, or a proven absence. */
export type RestorableSide = Exclude<SnapshotSide, { readonly kind: 'masked' }>

/** One ancestor directory whose filesystem identity the plan relies on. */
export interface AncestorIdentity {
  /** Absolute path of the directory. */
  readonly path: string
  /** Device number reported by `lstat`. */
  readonly dev: number
  /** Inode number reported by `lstat` (a file index on Windows). */
  readonly ino: number
}

/**
 * What the path's own last component was when the plan was made.
 *
 * An existing file records its `dev` + `ino`, not merely "a regular file was
 * there": between the plan and the write the name can be pointed at a different
 * file — the model's own next Turn, another tool, or a user — and overwriting
 * that one would destroy data this rewind never captured. The plan's identity
 * is the whole point of deciding before acting.
 */
export type TargetIdentity =
  /** No file existed at the path. */
  | { readonly kind: 'absent' }
  /** Identity and content at preflight, independent of the pre-Turn snapshot. */
  | { readonly kind: 'file'; readonly dev: number; readonly ino: number; readonly digest: string }

/**
 * The path identity one planned entry was classified against.
 *
 * Ancestors carry `dev` + `ino` because that is what makes "the same
 * directories" comparable after a plan: names can be re-pointed, identities
 * cannot. A component that did not exist is recorded so its later appearance is
 * detectable instead of being silently adopted.
 */
export interface PathIdentity {
  /** Existing ancestor directories, from the filesystem root down to the parent. */
  readonly ancestors: readonly AncestorIdentity[]
  /** The first path component that did not exist, when the chain was incomplete. */
  readonly missingFrom: string | undefined
  /** Whether the path itself existed as a regular file. */
  readonly target: TargetIdentity
}

/** One path the plan proved it can act on. */
export type PlannedEntry = SnapshotEntry & {
  readonly side: RestorableSide
  /** The identity every write or delete must still match. */
  readonly identity: PathIdentity
}

/**
 * What a restore would do, decided without writing anything.
 *
 * `ready` carries the narrowed side and the identity it was classified
 * against, so the apply step never re-derives the classification but can still
 * refuse to write through a path that changed in between. `integrity` describes
 * the Turn span the snapshot came from: a plan over an incomplete span is only
 * usable by the loose caller.
 */
export interface RestorePlan {
  /** The Turn whose state would be restored to. */
  readonly turn: number
  /** Paths that can be put back now, in snapshot order. */
  readonly ready: readonly PlannedEntry[]
  /** Paths already at the captured pre-state, where writing would be a no-op. */
  readonly already: readonly string[]
  /** Paths that cannot, each with the reason known before any write. */
  readonly skipped: readonly SkippedPath[]
  /** Whether the span the snapshot was read from is proven complete. */
  readonly integrity: RangeIntegrity
}

/** What one restore did. */
export interface RestoreReport {
  /** The Turn whose state was restored to. */
  readonly turn: number
  /** Paths rewritten with their captured bytes. */
  readonly restored: readonly string[]
  /** Paths deleted because the Turn created them. */
  readonly removed: readonly string[]
  /** Paths already at the captured pre-state; nothing was written to them. */
  readonly already: readonly string[]
  /** Paths left as they are, each with its reason. */
  readonly skipped: readonly SkippedPath[]
  /** Whether the span was proven complete; a partial span is not a clean rewind. */
  readonly integrity: RangeIntegrity
  /**
   * Set when a cancellation stopped the pass before every path was handled.
   *
   * The report is still the honest answer — what was written, what was not — and
   * a caller that threw instead would lose the counts the user needs to know that
   * a rewind happened halfway. The paths it never reached are simply not in it.
   */
  readonly stopped?: 'cancelled'
}

/** How a restore resolves files that changed after the Turn. */
export interface RestoreOptions {
  /** Store root and copy cap. */
  readonly config: StoreConfig
  /** Cancellation, checked between paths. */
  readonly signal?: AbortSignal | undefined
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** The message of a thrown value, for a report the user reads. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Every ancestor directory of `target`, from the filesystem root down to its
 * parent, in order. The target itself is not included.
 * @param target - absolute path.
 * @returns the ancestor chain.
 */
function ancestorsOf(target: string): string[] {
  const absolute = resolve(target)
  const root = parse(absolute).root
  const rest = relative(root, absolute)
  const parts = rest === '' ? [] : rest.split(sep).filter(part => part !== '')
  const chain = [root]
  for (let index = 0; index < parts.length - 1; index += 1) {
    const previous = chain[chain.length - 1] as string
    chain.push(join(previous, parts[index] as string))
  }
  return chain
}

/** One read-only classification outcome for a path. */
type Inspection =
  | { readonly identity: PathIdentity }
  | { readonly skip: SkipReason; readonly detail: string }

/**
 * Hash the file the caller opened using bounded scratch space. A workspace file
 * can be much larger than the captured side. Stop at the observed size and
 * reject a moving target instead of following an unbounded append.
 */
async function targetDigest(
  handle: FileHandle,
  expected: { readonly dev: number; readonly ino: number },
): Promise<string | undefined> {
  const before = await handle.stat()
  if (!before.isFile() || before.nlink !== 1 || before.dev !== expected.dev || before.ino !== expected.ino) return undefined
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(Math.min(before.size, 64 * 1024))
  let offset = 0
  while (offset < before.size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset)
    if (bytesRead === 0) return undefined
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  const after = await handle.stat()
  if (after.nlink !== 1 || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return undefined
  return hash.digest('hex')
}

/**
 * Classify one path's full directory chain without writing anything.
 *
 * Every existing component must be a real directory, not a symlink or junction.
 * That single rule covers the reported failure: with only the last component
 * checked, a parent junction made a restore write through it into an unrelated
 * file. A missing suffix is recorded, not rejected — the apply step creates the
 * directories only if they are still missing then.
 *
 * @param path - absolute path the snapshot recorded.
 * @returns the identity to bind the plan to, or why the path is skipped.
 */
async function inspectPath(path: string): Promise<Inspection> {
  const ancestors: AncestorIdentity[] = []
  let missingFrom: string | undefined
  for (const ancestor of ancestorsOf(path)) {
    let stats
    try {
      stats = await lstat(ancestor)
    } catch (error: unknown) {
      if (isMissing(error)) {
        missingFrom = ancestor
        break
      }
      throw error
    }
    if (stats.isSymbolicLink()) return { skip: 'symlink', detail: `${ancestor} is a symbolic link or junction` }
    if (!stats.isDirectory()) return { skip: 'failed', detail: `${ancestor} is not a directory` }
    ancestors.push({ path: ancestor, dev: stats.dev, ino: stats.ino })
  }
  if (missingFrom !== undefined) {
    return { identity: { ancestors, missingFrom, target: { kind: 'absent' } } }
  }
  let stats
  try {
    stats = await lstat(path)
  } catch (error: unknown) {
    if (!isMissing(error)) throw error
    return { identity: { ancestors, missingFrom: undefined, target: { kind: 'absent' } } }
  }
  if (stats.isSymbolicLink()) return { skip: 'symlink', detail: `${path} is a symbolic link` }
  if (!stats.isFile()) return { skip: 'failed', detail: `${path} is not a regular file` }
  const handle = await open(path, 'r')
  try {
    const digest = await targetDigest(handle, stats)
    if (digest === undefined) return { skip: 'conflict', detail: `${path} changed during planning or has multiple hard links` }
    const target = { kind: 'file' as const, dev: stats.dev, ino: stats.ino, digest }
    return { identity: { ancestors, missingFrom: undefined, target } }
  } finally {
    await handle.close()
  }
}

/** Human-readable meaning of each unproven post-state reason. */
const AFTER_REASON_TEXT: Record<AfterUnknownReason, string> = {
  legacy: 'the index was written before post-write state was recorded',
  unverified: 'the tool reported no post-write observation for this path',
  changed: 'the file changed before its post-write state could be read back',
  failed: 'the tool execution failed, so what it left behind is unknown',
  large: 'the post-write file is larger than the snapshot copy cap',
  'chain-broken': 'the path was changed outside the captured turns (by you, another session, or another tool),'
    + ' so the turns cannot be replayed as one chain',
}

/** What the before / after / current rule says to do with one entry. */
export type RestoreDecision =
  /** Current content is the proven post-Turn state: put the captured pre-state back. */
  | { readonly kind: 'restore' }
  /** Current content already is the captured pre-state: write nothing. */
  | { readonly kind: 'already' }
  /** Current content is neither proven state: a later change, not ours to undo. */
  | { readonly kind: 'conflict'; readonly detail: string }
  /** The post-Turn state was never proven, so no overwrite is safe. */
  | { readonly kind: 'unverified'; readonly detail: string }

/** Whether a side describes the file as preflight read it. */
function matchesCurrent(side: SnapshotSide | Exclude<NonNullable<SnapshotEntry['after']>, { readonly kind: 'unknown' }>, current: TargetIdentity): boolean {
  if (side.kind === 'absent' || current.kind === 'absent') return side.kind === current.kind
  return side.kind === 'file' && side.digest === current.digest
}

/**
 * The one before / after / current rule for putting a path back.
 *
 * - current equals the **proven after** state → the Turn's result is still
 *   there, so restoring the captured pre-state is safe;
 * - current equals the **captured before** state → already restored, nothing
 *   to write (repeating a restore must not rewrite or delete anything);
 * - anything else → a later change this rewind did not capture: conflict;
 * - no proven after (old index, no attributable observation, a changed file, a
 *   failed tool) → unverified: the current content cannot be attributed to the
 *   Turn, so it must not be overwritten.
 *
 * This is the only place that rule lives; the plan records its verdict and the
 * apply step re-verifies the identity it was decided against.
 *
 * @param entry - the stored path with its captured pre-state and post-state.
 * @param current - what the path holds now, as preflight read it.
 * @returns what to do with the path.
 */
export function decideRestore(entry: SnapshotEntry, current: TargetIdentity): RestoreDecision {
  const after = trustedAfter(entry)
  if (after === undefined) {
    const reason: AfterUnknownReason = entry.after?.kind === 'unknown' ? entry.after.reason : 'legacy'
    return { kind: 'unverified', detail: `the post-turn state cannot be proven: ${AFTER_REASON_TEXT[reason]}` }
  }
  if (matchesCurrent(after, current)) return { kind: 'restore' }
  if (matchesCurrent(entry.side, current)) return { kind: 'already' }
  return {
    kind: 'conflict',
    detail: `${entry.path} changed after the turn and is neither the captured pre-state nor the proven post-state`
      + ' (it was modified outside the captured turns by you, another session, or another tool)',
  }
}

/** Whether one verification outcome reports an existing target. */
type Verification =
  | { readonly ok: true; readonly existed: boolean }
  | { readonly ok: false; readonly skipped: SkippedPath }

/**
 * Re-verify the identity a plan entry was classified against.
 *
 * Runs immediately before the write/delete, because both the plan and this check
 * are separated from the operation by awaits. Ancestors must still be the same
 * real directories (same device and inode); a component recorded as missing must
 * still be missing; and an existing target must still be the **same file** —
 * the plan records its `dev` + `ino`, so a name re-pointed at another file is a
 * conflict rather than a file this rewind overwrites.
 *
 * The order of the checks is deliberate: the ancestors first, because a swapped
 * parent directory makes every later observation describe a different file.
 *
 * @param path - absolute path of the entry.
 * @param identity - identity recorded by the plan.
 * @returns whether the path is unchanged, and whether a target existed.
 */
async function verifyIdentity(path: string, identity: PathIdentity): Promise<Verification> {
  for (const recorded of identity.ancestors) {
    let stats
    try {
      stats = await lstat(recorded.path)
    } catch (error: unknown) {
      if (isMissing(error)) {
        return { ok: false, skipped: { path, reason: 'conflict', detail: `${recorded.path} disappeared after the plan` } }
      }
      throw error
    }
    if (stats.isSymbolicLink()) {
      return { ok: false, skipped: { path, reason: 'symlink', detail: `${recorded.path} became a symbolic link or junction` } }
    }
    if (!stats.isDirectory() || stats.dev !== recorded.dev || stats.ino !== recorded.ino) {
      return { ok: false, skipped: { path, reason: 'conflict', detail: `${recorded.path} was replaced after the plan` } }
    }
  }
  if (identity.missingFrom !== undefined) {
    const chain = ancestorsOf(path)
    const start = chain.indexOf(identity.missingFrom)
    for (let index = start < 0 ? 0 : start; index < chain.length; index += 1) {
      const component = chain[index] as string
      try {
        await lstat(component)
      } catch (error: unknown) {
        if (isMissing(error)) continue
        throw error
      }
      return { ok: false, skipped: { path, reason: 'conflict', detail: `${component} appeared after the plan` } }
    }
    return { ok: true, existed: false }
  }
  let stats
  try {
    stats = await lstat(path)
  } catch (error: unknown) {
    if (!isMissing(error)) throw error
    if (identity.target.kind === 'file') {
      return { ok: false, skipped: { path, reason: 'conflict', detail: `${path} disappeared after the plan` } }
    }
    return { ok: true, existed: false }
  }
  if (stats.isSymbolicLink()) {
    return { ok: false, skipped: { path, reason: 'symlink', detail: `${path} became a symbolic link` } }
  }
  if (!stats.isFile()) {
    return { ok: false, skipped: { path, reason: 'conflict', detail: `${path} is no longer a regular file` } }
  }
  if (identity.target.kind === 'absent') {
    return { ok: false, skipped: { path, reason: 'conflict', detail: `${path} appeared after the plan` } }
  }
  if (stats.dev !== identity.target.dev || stats.ino !== identity.target.ino) {
    return {
      ok: false,
      skipped: { path, reason: 'conflict', detail: `${path} was replaced by a different file after the plan` },
    }
  }
  return { ok: true, existed: true }
}

/** Finish all positioned writes before dropping any old tail. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset)
    if (bytesWritten === 0) throw new Error(`restore write stopped after ${offset} of ${bytes.length} bytes`)
    offset += bytesWritten
  }
  await handle.truncate(bytes.length)
  await handle.sync()
}

/**
 * Apply the captured side against the file and bytes observed at preflight.
 *
 * The write happens through **one handle**: the file is opened without
 * truncation and checked through that same handle. Recheck the name after
 * hashing in case the open file was moved while it was being read.
 *
 * A path the plan recorded as **absent** — the Turn deleted a file that must come
 * back — is created exclusively, so a file that appeared meanwhile is reported
 * instead of overwritten. That is the same rule as the identity check, expressed
 * for the case where there is no identity to compare.
 *
 * @param entry - preflight decision and captured side.
 * @param bytes - the captured bytes, or undefined to remove a created file.
 * @param options - store, conflict policy, cancellation.
 * @returns the outcome, or the skip that explains why nothing was written.
 */
async function applyToTarget(
  entry: PlannedEntry,
  bytes: Buffer | undefined,
  options: RestoreOptions,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly skipped: SkippedPath } | { readonly stopped: 'cancelled' }> {
  const { path, identity } = entry
  const cancelled = () => options.signal?.aborted === true
  /** Report a conflict for this path. */
  const conflict = (detail: string): { readonly ok: false; readonly skipped: SkippedPath } =>
    ({ ok: false, skipped: { path, reason: 'conflict', detail } })

  if (identity.target.kind === 'absent') {
    if (bytes === undefined) return { ok: true }
    // The file was gone when the plan was made (the Turn deleted it). Creation is
    // exclusive: a path somebody else re-created is not this rewind's to overwrite.
    if (cancelled()) return { stopped: 'cancelled' }
    await mkdir(dirname(path), { recursive: true })
    if (cancelled()) return { stopped: 'cancelled' }
    let handle
    try {
      handle = await open(path, 'wx')
    } catch (error: unknown) {
      if (!isMissing(error) && (error as { code?: unknown }).code !== 'EEXIST') throw error
      return conflict(`${path} appeared after the plan; not overwriting it`)
    }
    try {
      await writeAll(handle, bytes)
    } finally {
      await handle.close()
    }
    return { ok: true }
  }

  let handle
  try {
    handle = await open(path, bytes === undefined ? 'r' : 'r+')
  } catch (error: unknown) {
    if (!isMissing(error)) throw error
    return conflict(`${path} disappeared after the plan`)
  }

  try {
    const current = await targetDigest(handle, identity.target)
    if (current !== identity.target.digest) return conflict(`${path} changed after the plan or has multiple hard links`)
    const verified = await verifyIdentity(path, identity)
    if (!verified.ok) return verified
    if (cancelled()) return { stopped: 'cancelled' }
    if (bytes === undefined) {
      await unlink(path)
      return { ok: true }
    }
    await writeAll(handle, bytes)
    return { ok: true }
  } finally {
    await handle.close()
  }
}

/**
 * Classify one snapshot without writing anything.
 *
 * Each path is classified by the single before / after / current rule
 * ({@link decideRestore}): a path already at its captured pre-state needs no
 * write, a path at its proven post-state can be put back, and anything else —
 * including a post-state the store could never prove — is left alone and
 * reported. The apply step re-verifies the identity the verdict was decided
 * against, so a file that changes in between is reported as a conflict rather
 * than overwritten on a stale decision.
 *
 * A read that fails while classifying becomes a `failed` skip instead of a throw:
 * one unreadable path must not abort the others, and the report is where the
 * caller can see it.
 *
 * @param snapshot - the state to classify.
 * @param config - store root.
 * @param integrity - completeness of the Turn span the snapshot was read from.
 *   Single-snapshot callers are complete by construction; a merged range read
 *   must pass what {@link readSnapshotRange} reported.
 * @returns what can be applied now and what cannot.
 */
export async function planRestore(
  snapshot: StoredSnapshot,
  config: StoreConfig,
  integrity: RangeIntegrity = { kind: 'complete' },
): Promise<RestorePlan> {
  const ready: PlannedEntry[] = []
  const already: string[] = []
  // A write this store deliberately refused to capture is a skip from the
  // start: it was never restorable, and reporting it here is what keeps a
  // mixed local/non-local span from passing as a complete restore.
  const skipped: SkippedPath[] = (snapshot.unrestorable ?? []).map((write: UnrestorableWrite) => ({
    path: write.path,
    reason: write.reason,
    detail: 'changed on another execution host, whose files this plugin cannot read',
  }))

  for (const entry of snapshot.entries) {
    const { path, side } = entry
    if (side.kind === 'masked') {
      skipped.push({ path, reason: 'masked', detail: side.reason })
      continue
    }
    try {
      const inspected = await inspectPath(path)
      if ('skip' in inspected) {
        skipped.push({ path, reason: inspected.skip, detail: inspected.detail })
        continue
      }
      const decision = decideRestore(entry, inspected.identity.target)
      if (decision.kind === 'unverified') {
        skipped.push({ path, reason: 'unverified', detail: decision.detail })
        continue
      }
      if (decision.kind === 'conflict') {
        skipped.push({ path, reason: 'conflict', detail: decision.detail })
        continue
      }
      if (decision.kind === 'already') {
        already.push(path)
        continue
      }
      if (side.kind === 'file') {
        // Read through the store's own accessor instead of probing the path it
        // would compute: where a copy lives is the store's fact, not this
        // module's, and so is whether the copy still is what the index says. The
        // apply step reads the bytes again, and one extra read is a smaller
        // price than a second notion of "the copy is there".
        try {
          await readCopy(side, config)
        } catch (error: unknown) {
          if (isMissing(error)) {
            skipped.push({ path, reason: 'missing-copy' })
            continue
          }
          if (error instanceof CopyIntegrityError) {
            skipped.push({ path, reason: 'bad-copy', detail: error.message })
            continue
          }
          throw error
        }
      }
      ready.push({ path, side, at: entry.at, identity: inspected.identity })
    } catch (error: unknown) {
      skipped.push({ path, reason: 'failed', detail: messageOf(error) })
    }
  }

  return { turn: snapshot.turn, ready, already, skipped, integrity }
}

/**
 * Apply a plan that was decided earlier.
 *
 * The plan is the whole input: nothing here re-derives what can be restored.
 * That is what lets a caller classify once (before it commits to anything —
 * opening a turn, clearing a composer) and then act on exactly what it told the
 * user. What is left is the writing, the identity re-check, the conflict
 * decision that needs the file's current bytes, and the failures that only
 * exist once a write is attempted. The re-check compares the plan's content
 * digest (taken when the verdict was decided) with the file as it is now, so a
 * change between planning and applying is reported as a conflict rather than
 * overwritten on a stale decision. A copy that disappears between the plan and
 * the read is reported as `failed` with the missing-file error rather than as
 * `missing-copy`, because at that point it is a failure of this rewrite, not
 * something the plan could have seen.
 *
 * Paths are handled independently: one failure is reported and the rest still
 * run, because a partial restore the user can see beats an abort that leaves the
 * workspace in neither state.
 *
 * **Residual race:** the identity is verified immediately before each write or
 * delete, but the write itself opens the path by name. A process that swaps a
 * directory or the target for a link between that check and the write can still
 * redirect it; Node exposes no `openat`, so this module cannot make the pair
 * atomic and says so instead of claiming otherwise.
 *
 * @param plan - the classification to carry out.
 * @param options - store, conflict policy, and cancellation.
 * @returns what was restored, removed, and skipped.
 */
export async function applyRestorePlan(plan: RestorePlan, options: RestoreOptions): Promise<RestoreReport> {
  const restored: string[] = []
  const removed: string[] = []
  const already: string[] = [...plan.already]
  const skipped: SkippedPath[] = [...plan.skipped]
  let stopped: 'cancelled' | undefined

  for (const entry of plan.ready) {
    // Cancellation is a stop, not a throw: the paths already handled are real
    // changes on disk, and a thrown error would take their report with it.
    if (options.signal?.aborted === true) {
      stopped = 'cancelled'
      break
    }
    const { path } = entry
    try {
      let bytes: Buffer | undefined
      try {
        if (entry.side.kind === 'file') bytes = await readCopy(entry.side, options.config)
      } catch (error: unknown) {
        // A copy that disappeared after the plan, or one that no longer is the
        // bytes its index names, is this path's problem and nobody else's: the
        // rest of the restore still runs, and the report says which path was
        // left alone and why.
        if (isMissing(error)) skipped.push({ path, reason: 'missing-copy' })
        else if (error instanceof CopyIntegrityError) skipped.push({ path, reason: 'bad-copy', detail: error.message })
        else skipped.push({ path, reason: 'failed', detail: messageOf(error) })
        continue
      }
      // The chain is verified **before** anything is opened: a swapped parent
      // directory or a junction at the target must be reported as such, not as a
      // different file that the open happened to land on.
      const verified = await verifyIdentity(path, entry.identity)
      if (!verified.ok) {
        skipped.push(verified.skipped)
        continue
      }
      const written = await applyToTarget(entry, bytes, options)
      if ('stopped' in written) {
        stopped = written.stopped
        break
      }
      if (!written.ok) {
        skipped.push(written.skipped)
        continue
      }
      if (bytes !== undefined) restored.push(path)
      else if (verified.existed) removed.push(path)
    } catch (error: unknown) {
      skipped.push({ path, reason: 'failed', detail: messageOf(error) })
    }
  }

  return {
    turn: plan.turn, restored, removed, already, skipped, integrity: plan.integrity,
    ...stopped === undefined ? {} : { stopped },
  }
}

/**
 * Plan one snapshot and apply it.
 *
 * Shorthand for the callers that have nothing to decide between the two steps;
 * the host uses {@link planRestore} and {@link applyRestorePlan} apart so a
 * refusal can be reported before it commits to a turn.
 *
 * @param snapshot - the Turn state to restore to.
 * @param options - store, conflict policy, and cancellation.
 * @returns what was restored, removed, and skipped.
 */
export async function restoreSnapshot(snapshot: StoredSnapshot, options: RestoreOptions): Promise<RestoreReport> {
  // Checked before planning so an aborted restore never even reads the store.
  options.signal?.throwIfAborted()
  return await applyRestorePlan(await planRestore(snapshot, options.config), options)
}
