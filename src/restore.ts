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
 * - A file the user changed **after** the Turn is a conflict. The caller decides
 *   whether to overwrite it; this module only reports the choice it was given.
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

import { lstat, mkdir, open, rm } from 'node:fs/promises'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'

import type { RangeIntegrity, SnapshotEntry, SnapshotSide, StoredSnapshot, UnrestorableWrite } from './index-format.ts'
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
  /** A regular file existed at the path, with the identity it had then. */
  | { readonly kind: 'file'; readonly dev: number; readonly ino: number }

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
  /** Replace a file whose current bytes differ from the snapshot's. */
  readonly overwrite: boolean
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
  return { identity: { ancestors, missingFrom: undefined, target: { kind: 'file', dev: stats.dev, ino: stats.ino } } }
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
    return { ok: true, existed: false }
  }
  if (stats.isSymbolicLink()) {
    return { ok: false, skipped: { path, reason: 'symlink', detail: `${path} became a symbolic link` } }
  }
  if (!stats.isFile()) {
    return { ok: false, skipped: { path, reason: 'conflict', detail: `${path} is no longer a regular file` } }
  }
  if (identity.target.kind === 'file' && (stats.dev !== identity.target.dev || stats.ino !== identity.target.ino)) {
    return {
      ok: false,
      skipped: { path, reason: 'conflict', detail: `${path} was replaced by a different file after the plan` },
    }
  }
  return { ok: true, existed: true }
}

/**
 * Put `bytes` at `path`, bound to the identity the plan recorded.
 *
 * The write happens through **one handle**: the file is opened without
 * truncation, its `dev` + `ino` are compared with the plan's, the current bytes
 * are read through the same handle when the caller has not allowed overwriting,
 * and only then is it truncated and written. Opening by name, checking, and
 * writing by name would leave three separate opportunities for the name to point
 * somewhere else in between; this leaves one (the handle itself cannot be
 * re-pointed).
 *
 * A path the plan recorded as **absent** — the Turn deleted a file that must come
 * back — is created exclusively, so a file that appeared meanwhile is reported
 * instead of overwritten. That is the same rule as the identity check, expressed
 * for the case where there is no identity to compare.
 *
 * @param path - absolute path to write.
 * @param identity - the plan's identity for this path.
 * @param bytes - the captured bytes.
 * @param options - store, conflict policy, cancellation.
 * @returns the outcome, or the skip that explains why nothing was written.
 */
async function writeThroughIdentity(
  path: string,
  identity: PathIdentity,
  bytes: Buffer,
  options: RestoreOptions,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly skipped: SkippedPath }> {
  /** Report a conflict for this path. */
  const conflict = (detail: string): { readonly ok: false; readonly skipped: SkippedPath } =>
    ({ ok: false, skipped: { path, reason: 'conflict', detail } })

  if (identity.target.kind === 'absent') {
    // The file was gone when the plan was made (the Turn deleted it). Creation is
    // exclusive: a path somebody else re-created is not this rewind's to overwrite.
    let handle
    try {
      handle = await open(path, 'wx')
    } catch (error: unknown) {
      if (!isMissing(error) && (error as { code?: unknown }).code !== 'EEXIST') throw error
      return conflict(`${path} appeared after the plan; not overwriting it`)
    }
    try {
      await handle.write(bytes, 0, bytes.length, 0)
      await handle.sync().catch(() => {})
    } finally {
      await handle.close()
    }
    return { ok: true }
  }

  let handle
  try {
    handle = await open(path, 'r+')
  } catch (error: unknown) {
    if (!isMissing(error)) throw error
    // The file the plan saw is gone. Writing the captured bytes is still the
    // right outcome, but only into a path nobody else has taken since.
    if (!options.overwrite) return conflict(`${path} disappeared after the plan`)
    let created
    try {
      created = await open(path, 'wx')
    } catch (inner: unknown) {
      if (isMissing(inner) || (inner as { code?: unknown }).code === 'EEXIST') {
        return conflict(`${path} appeared after the plan; not overwriting it`)
      }
      throw inner
    }
    try {
      await created.write(bytes, 0, bytes.length, 0)
      await created.sync().catch(() => {})
    } finally {
      await created.close()
    }
    return { ok: true }
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) return conflict(`${path} is no longer a regular file`)
    if (info.dev !== identity.target.dev || info.ino !== identity.target.ino) {
      return conflict(`${path} was replaced by a different file after the plan`)
    }
    if (!options.overwrite) {
      // Read the current bytes through the same handle the write will use, so the
      // conflict decision and the write describe one file.
      const current = Buffer.alloc(info.size)
      let read = 0
      while (read < current.length) {
        const { bytesRead } = await handle.read(current, read, current.length - read, read)
        if (bytesRead === 0) break
        read += bytesRead
      }
      if (read !== current.length || !current.equals(bytes)) {
        return conflict(`${path} changed since the turn`)
      }
    }
    await handle.truncate(0)
    await handle.write(bytes, 0, bytes.length, 0)
    await handle.sync().catch(() => {})
    return { ok: true }
  } finally {
    await handle.close()
  }
}

/**
 * Classify one snapshot without writing anything.
 *
 * Only what a read can settle is decided here: a masked side, a path whose
 * directory chain is not plain directories, a stored copy that is gone. Whether
 * a rewrite is a conflict depends on the bytes the file holds *at the moment of
 * writing* and on the caller's policy, so it stays in the apply step — deciding
 * it now would report a stale answer.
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

  return { turn: snapshot.turn, ready, skipped, integrity }
}

/**
 * Merge consecutive Turns' snapshots into the state a rewind restores.
 *
 * Retracting an earlier message retracts every Turn after it, so the workspace
 * has to go back past all of their work, not just the earliest one's. The rule is
 * **earliest pre-state per path**: the first Turn that touched a path names the
 * value to put back, because each later Turn's pre-state is itself a state this
 * rewind is undoing.
 *
 * A path that only a later Turn touched therefore keeps that Turn's side, which
 * is what makes creations undoable: a file created in Turn 5 is recorded as
 * `absent` there, no earlier Turn ever saw it, and restoring deletes it.
 *
 * The result is a synthetic snapshot rather than a list, so the restore keeps one
 * Turn number to report, one entry order (first touched), and one shape.
 *
 * @param snapshots - Turn snapshots, in any order.
 * @returns the merged snapshot, or undefined when nothing was captured at all.
 */
export function mergeSnapshots(snapshots: readonly StoredSnapshot[]): StoredSnapshot | undefined {
  const ordered = [...snapshots].sort((left, right) => left.turn - right.turn)
  const earliest = ordered[0]
  if (earliest === undefined) return undefined
  // Map keeps insertion order, so the entries come out in first-touched order.
  const entries = new Map<string, SnapshotEntry>()
  // Refusals merge the same way: the earliest Turn that named a path owns the
  // reason, and one unrestorable write anywhere in the span keeps it unrestorable.
  const unrestorable = new Map<string, UnrestorableWrite>()
  for (const snapshot of ordered) {
    for (const write of snapshot.unrestorable ?? []) {
      if (!unrestorable.has(write.path)) unrestorable.set(write.path, write)
    }
    for (const entry of snapshot.entries) {
      if (entries.has(entry.path)) continue
      entries.set(entry.path, entry)
    }
  }
  return {
    sessionId: earliest.sessionId,
    turn: earliest.turn,
    entries: [...entries.values()],
    ...unrestorable.size === 0 ? {} : { unrestorable: [...unrestorable.values()] },
  }
}

/**
 * Apply a plan that was decided earlier.
 *
 * The plan is the whole input: nothing here re-derives what can be restored.
 * That is what lets a caller classify once (before it commits to anything —
 * opening a turn, clearing a composer) and then act on exactly what it told the
 * user. What is left is the writing, the identity re-check, the conflict
 * decision that needs the file's current bytes, and the failures that only
 * exist once a write is attempted. A copy that disappears between the plan and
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
      if (entry.side.kind === 'absent') {
        const verified = await verifyIdentity(path, entry.identity)
        if (!verified.ok) {
          skipped.push(verified.skipped)
          continue
        }
        // The Turn created this file; undoing it means removing it. An absent
        // path needs no work, and a chain recorded as missing stays untouched.
        if (!verified.existed) continue
        await rm(path, { force: true })
        removed.push(path)
        continue
      }
      let bytes: Buffer
      try {
        bytes = await readCopy(entry.side, options.config)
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
      await mkdir(dirname(path), { recursive: true })
      // The target identity, the conflict decision and the write are one step,
      // because all three must describe the same file: `writeThroughIdentity`
      // opens the path once and does the rest through that handle.
      const written = await writeThroughIdentity(path, entry.identity, bytes, options)
      if (!written.ok) {
        skipped.push(written.skipped)
        continue
      }
      restored.push(path)
    } catch (error: unknown) {
      skipped.push({ path, reason: 'failed', detail: messageOf(error) })
    }
  }

  return { turn: plan.turn, restored, removed, skipped, integrity: plan.integrity, ...stopped === undefined ? {} : { stopped } }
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
