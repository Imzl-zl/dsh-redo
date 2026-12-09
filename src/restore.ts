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
 * **Deciding and doing are separate steps.** {@link planRestore} answers "what
 * would this restore do" without writing, and {@link applyRestorePlan} carries
 * out exactly that answer. The rules about what can be put back therefore live
 * in one place: a second copy of them would eventually disagree with what the
 * user was shown, and re-deriving them at apply time would quietly override a
 * pre-flight the caller had already reported.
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
import { readCopy, type SnapshotEntry, type SnapshotSide, type StoreConfig } from './snapshot.ts'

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

/** One path the plan proved it can act on. */
export type PlannedEntry = SnapshotEntry & { readonly side: RestorableSide }

/**
 * What a restore would do, decided without writing anything.
 *
 * `ready` carries the narrowed side rather than a bare {@link SnapshotEntry}: the
 * plan's whole value is that its consumer never has to re-check whether a side
 * can be written, so the type states that and the apply step cannot drift from
 * the classification.
 */
export interface RestorePlan {
  /** The Turn whose state would be restored to. */
  readonly turn: number
  /** Paths that can be put back now, in snapshot order. */
  readonly ready: readonly PlannedEntry[]
  /** Paths that cannot, each with the reason known before any write. */
  readonly skipped: readonly SkippedPath[]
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

/** The message of a thrown value, for a report the user reads. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

/**
 * Classify one snapshot without writing anything.
 *
 * Only what a read can settle is decided here: a masked side, a path that is now
 * a symlink, and a stored copy that is gone. Whether a rewrite is a conflict
 * depends on the bytes the file holds *at the moment of writing* and on the
 * caller's policy, so it stays in the apply step — deciding it now would report a
 * stale answer.
 *
 * A read that fails while classifying becomes a `failed` skip instead of a throw:
 * one unreadable path must not abort the others, and the report is where the
 * caller can see it.
 *
 * @param snapshot - the state to classify.
 * @param config - store root.
 * @returns what can be applied now and what cannot.
 */
export async function planRestore(snapshot: StoredSnapshot, config: StoreConfig): Promise<RestorePlan> {
  const ready: PlannedEntry[] = []
  const skipped: SkippedPath[] = []

  for (const entry of snapshot.entries) {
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
      if (side.kind === 'file') {
        // Read through the store's own accessor instead of probing the path it
        // would compute: where a copy lives is the store's fact, not this
        // module's. The apply step reads the bytes again, and one extra read is
        // a smaller price than a second notion of "the copy is there".
        try {
          await readCopy(side, config)
        } catch (error: unknown) {
          if (!isMissing(error)) throw error
          skipped.push({ path, reason: 'missing-copy' })
          continue
        }
      }
      ready.push({ path, side, at: entry.at })
    } catch (error: unknown) {
      skipped.push({ path, reason: 'failed', detail: messageOf(error) })
    }
  }

  return { turn: snapshot.turn, ready, skipped }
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
  for (const snapshot of ordered) {
    for (const entry of snapshot.entries) {
      if (entries.has(entry.path)) continue
      entries.set(entry.path, entry)
    }
  }
  return { sessionId: earliest.sessionId, turn: earliest.turn, entries: [...entries.values()] }
}

/**
 * Apply a plan that was decided earlier.
 *
 * The plan is the whole input: nothing here re-derives what can be restored.
 * That is what lets a caller classify once (before it commits to anything —
 * opening a turn, clearing a composer) and then act on exactly what it told the
 * user. What is left is the writing, the conflict decision that needs the file's
 * current bytes, and the failures that only exist once a write is attempted. A
 * copy that disappears between the plan and the read is reported as `failed`
 * with the missing-file error rather than as `missing-copy`, because at that
 * point it is a failure of this rewrite, not something the plan could have seen.
 *
 * Paths are handled independently: one failure is reported and the rest still
 * run, because a partial restore the user can see beats an abort that leaves the
 * workspace in neither state.
 *
 * @param plan - the classification to carry out.
 * @param options - store, conflict policy, and cancellation.
 * @returns what was restored, removed, and skipped.
 */
export async function applyRestorePlan(plan: RestorePlan, options: RestoreOptions): Promise<RestoreReport> {
  const restored: string[] = []
  const removed: string[] = []
  const skipped: SkippedPath[] = [...plan.skipped]

  for (const entry of plan.ready) {
    options.signal?.throwIfAborted()
    const { path } = entry
    try {
      if (entry.side.kind === 'absent') {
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
      const bytes = await readCopy(entry.side, options.config)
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
      skipped.push({ path, reason: 'failed', detail: messageOf(error) })
    }
  }

  return { turn: plan.turn, restored, removed, skipped }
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
