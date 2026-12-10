/**
 * Per-Turn capture bookkeeping for one rewind.
 *
 * The `fs/*-intent` waterfalls fire immediately before a file tool writes, so
 * this recorder sees every path a Turn is about to change and nothing else.
 * Captures are memory-resident until the Turn closes, then written as one JSON
 * index per `(session, turn)`; the bytes themselves are already in the
 * content-addressed store, so the index is small and a Turn that changes
 * nothing writes no file at all.
 *
 * **One snapshot per Turn, not per message.** A rewind to message *S* retracts
 * everything from *S* to the surface tail, so the state to restore is "what the
 * Turn containing *S* looked like before it wrote anything". That is exactly
 * what the Turn's own capture set holds: the first side seen for each path,
 * because later writes in the same Turn would otherwise overwrite the value the
 * restore needs.
 *
 * The Turns *after* the target one are retracted too, so their own work has to
 * be undone as well: {@link readSnapshotRange} lists them and `restore.ts`
 * merges them into the one state the rewind goes back to.
 *
 * @module dsh-redo/record
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { capturePath, sweepObjects, type CaptureOutcome, type SnapshotEntry, type SnapshotSide, type StoreConfig } from './snapshot.ts'

/** One Turn's captures, as persisted. */
export interface StoredSnapshot {
  /** Session the Turn belongs to. */
  readonly sessionId: string
  /** Turn number, as the session log numbered it. */
  readonly turn: number
  /** Captured paths in first-write order. */
  readonly entries: readonly SnapshotEntry[]
}

/** Where one Session's Turn indexes live. */
function sessionDirectory(config: StoreConfig, sessionId: string): string {
  return join(config.root, 'index', encodeURIComponent(sessionId))
}

/** The index file of one Turn. */
function indexPath(config: StoreConfig, sessionId: string, turn: number): string {
  return join(sessionDirectory(config, sessionId), `${turn}.json`)
}

/**
 * Track the paths one Turn is about to change.
 *
 * A capture is taken on the **first** write to a path in a Turn and reused
 * afterwards, which is what makes the result "the state before this Turn" and
 * not "the state before the last edit in this Turn".
 *
 * Reads are on the write path of a file tool, so a capture failure must not
 * fail the tool: it is recorded as a refusal and reported to the user when the
 * restore runs, which is the only moment it matters.
 */
export class TurnCapture {
  /** First side seen for each path, keyed by canonical absolute path. */
  private readonly sides = new Map<string, SnapshotSide>()
  /** Capture order, kept so a restore can report paths in the order they changed. */
  private readonly order: string[] = []
  /** Captures still in flight, so a Turn closing waits for the tools that started them. */
  private readonly pending = new Set<Promise<void>>()
  /** Capture timestamps, filled when the read finishes. */
  private readonly capturedAt = new Map<string, number>()
  private readonly config: StoreConfig
  private readonly sessionId: string
  private readonly turn: number
  private readonly warn: (message: string) => void

  constructor(
    config: StoreConfig,
    sessionId: string,
    turn: number,
    warn: (message: string) => void,
  ) {
    this.config = config
    this.sessionId = sessionId
    this.turn = turn
    this.warn = warn
  }

  /** Whether this recorder belongs to `(sessionId, turn)`. */
  matches(sessionId: string, turn: number): boolean {
    return this.sessionId === sessionId && this.turn === turn
  }

  /** Number of distinct paths captured so far. */
  get size(): number {
    return this.order.length
  }

  /**
   * Capture one path unless this Turn already saw it.
   *
   * Registration happens before the `await`, so two tools writing the same path
   * in one step cannot both decide they are first.
   *
   * @param absolute - canonical absolute path the tool is about to write.
   */
  capture(absolute: string): void {
    if (this.sides.has(absolute)) return
    // Claim the slot now; the real side lands when the read finishes.
    this.sides.set(absolute, { kind: 'absent' })
    this.order.push(absolute)
    const task = this.store(absolute)
    this.pending.add(task)
    void task.finally(() => { this.pending.delete(task) })
  }

  /** Resolves once every capture that started before this call has settled. */
  async settled(): Promise<void> {
    await Promise.all([...this.pending])
  }

  /**
   * Digests of the copies this Turn holds.
   *
   * The index that names them only exists once the Turn closes, so a sweep that
   * runs while the Turn is still open would find no reference to them; this set
   * is how the caller tells the sweep to leave them alone. Only `file` sides
   * carry bytes — an `absent` or masked side protects nothing.
   *
   * A capture still in flight contributes nothing: its digest is computed from
   * bytes this recorder has not read back yet.
   *
   * @returns the digests captured so far, as a snapshot of the current set.
   */
  capturedDigests(): ReadonlySet<string> {
    const digests = new Set<string>()
    for (const side of this.sides.values()) {
      if (side.kind === 'file') digests.add(side.digest)
    }
    return digests
  }

  /**
   * Write this Turn's index, if anything was captured.
   * @returns the persisted snapshot, or undefined for a Turn that changed nothing.
   */
  async close(): Promise<StoredSnapshot | undefined> {
    await this.settled()
    if (this.order.length === 0) return undefined
    const entries: SnapshotEntry[] = this.order.map(path => ({
      path,
      side: this.sides.get(path) as SnapshotSide,
      at: this.capturedAt.get(path) ?? Date.now(),
    }))
    const stored: StoredSnapshot = { sessionId: this.sessionId, turn: this.turn, entries }
    const file = indexPath(this.config, this.sessionId, this.turn)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(stored), 'utf8')
    return stored
  }

  private async store(absolute: string): Promise<void> {
    let outcome: CaptureOutcome
    try {
      outcome = await capturePath(absolute, this.config)
    } catch (error: unknown) {
      // A file that vanished between the tool's resolve and this read is absent,
      // not an error; anything else is a real capture failure worth surfacing.
      this.warn(`snapshot: cannot capture ${absolute}: ${String(error)}`)
      this.sides.set(absolute, { kind: 'masked', reason: 'irregular' })
      return
    }
    this.sides.set(absolute, outcome.ok
      ? outcome.side
      : { kind: 'masked', reason: outcome.reason })
    this.capturedAt.set(absolute, Date.now())
  }
}

/**
 * Read one Turn's persisted snapshot.
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param turn - Turn number.
 * @returns the snapshot, or undefined when that Turn captured nothing.
 */
export async function readTurnSnapshot(
  config: StoreConfig,
  sessionId: string,
  turn: number,
): Promise<StoredSnapshot | undefined> {
  try {
    const text = await readFile(indexPath(config, sessionId, turn), 'utf8')
    return JSON.parse(text) as StoredSnapshot
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Every persisted Turn number of one Session, ascending.
 *
 * A rewind needs the snapshot of the Turn that *contains* the message, and the
 * message-to-Turn mapping is the caller's; this only answers which Turns have
 * one.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @returns the Turn numbers with a stored index.
 */
export async function listTurns(config: StoreConfig, sessionId: string): Promise<number[]> {
  const directory = sessionDirectory(config, sessionId)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return []
    throw error
  }
  return names
    .filter(name => name.endsWith('.json'))
    .map(name => Number(name.slice(0, -'.json'.length)))
    .filter(turn => Number.isSafeInteger(turn) && turn >= 0)
    .sort((a, b) => a - b)
}


/**
 * Every session id that still has at least one Turn index.
 * @param config - store root.
 * @returns the encoded directory names as session ids.
 */
export async function listSessions(config: StoreConfig): Promise<string[]> {
  const directory = join(config.root, 'index')
  try {
    return (await readdir(directory)).map(name => decodeURIComponent(name))
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return []
    throw error
  }
}

/**
 * Read every stored snapshot from `fromTurn` onwards, ascending.
 *
 * Retracting an earlier message retracts every Turn after it, so the state to
 * put back is each of those Turns' pre-states merged in Turn order; this is
 * where that list comes from. Turns without an index are skipped rather than
 * padded: a Turn that changed no files has no state to merge, and a sweep that
 * runs between the listing and the read legitimately removes one.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param fromTurn - first Turn number to include.
 * @returns the stored snapshots, ascending by Turn.
 */
export async function readSnapshotRange(
  config: StoreConfig,
  sessionId: string,
  fromTurn: number,
): Promise<StoredSnapshot[]> {
  const snapshots: StoredSnapshot[] = []
  for (const turn of await listTurns(config, sessionId)) {
    if (turn < fromTurn) continue
    const stored = await readTurnSnapshot(config, sessionId, turn)
    if (stored !== undefined) snapshots.push(stored)
  }
  return snapshots
}

/** What one retention sweep removed and what it kept. */
export interface SweepReport {
  /** Turn indexes deleted because the Session held more than the configured count. */
  readonly expiredTurns: number
  /** Turn indexes deleted because the Session had not been written to for longer than the configured age. */
  readonly agedTurns: number
  /** Content copies nothing still holds, deleted last. */
  readonly orphanCopies: number
  /** Digests the sweep left in place: those a surviving index or a live capture still names. */
  readonly keptDigests: number
}

/** The empty protection set, shared so the default costs no allocation. */
const NO_DIGESTS: ReadonlySet<string> = new Set()

/**
 * Enforce the retention policy.
 *
 * Two independent bounds, both configurable, because they answer different
 * needs: `keepTurns` bounds how far back a rewind can reach, `keepDays` bounds
 * how long a Session nobody reopened stays on disk. Copies are swept **after**
 * the indexes, from what the survivors actually reference, so a digest shared
 * by an expired Turn and a surviving one is never deleted.
 *
 * Each Session's directory is judged on **its own** surviving indexes. The
 * survivor set also holds every other Session's files, so asking whether *it* is
 * empty makes a Session's directory depend on who else happens to be on disk:
 * a Session that lost every Turn then keeps its (empty) directory whenever some
 * other Session still has one.
 *
 * A missing timestamp is treated as "just written": sweeping it away would lose
 * a snapshot the user can still reach, and the next sweep with a real mtime will
 * collect it.
 *
 * @param config - store root.
 * @param policy - the resolved retention settings.
 * @param now - epoch milliseconds, injected so the sweep is testable.
 * @param keep - digests a live in-memory capture still holds. A Turn writes its
 *   index only when it closes, so a sweep can run while copies exist that
 *   nothing on disk names yet; they are unioned into the keep set, because
 *   deleting one turns the rewind of the running Turn into a no-op.
 * @returns what the sweep removed.
 */
export async function sweepRetention(
  config: StoreConfig,
  policy: { readonly keepTurns: number, readonly keepDays: number },
  now: number = Date.now(),
  keep: ReadonlySet<string> = NO_DIGESTS,
): Promise<SweepReport> {
  const cutoff = now - policy.keepDays * 24 * 60 * 60 * 1000
  const survivors = new Set<string>()
  let expiredTurns = 0
  let agedTurns = 0

  for (const sessionId of await listSessions(config)) {
    const directory = sessionDirectory(config, sessionId)
    const turns = await listTurns(config, sessionId)
    if (turns.length === 0) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      continue
    }
    // Turn numbers ascend, so the newest allowed Turn is the cut point.
    const newest = turns[turns.length - 1] as number
    const keepFrom = newest - policy.keepTurns + 1
    let lastWrite = 0
    // Note: .agents/notes/implemented/2026-12-10-performance-without-semantic-loss.md
    /** Indexes of *this* Session that survive, so its directory is judged on them alone. */
    const kept: string[] = []
    for (const turn of turns) {
      const file = indexPath(config, sessionId, turn)
      if (lastWrite < cutoff) {
        let modified = now
        try {
          modified = (await stat(file)).mtimeMs
        } catch {
          // A stat failure must not delete anything; treat it as fresh.
        }
        lastWrite = Math.max(lastWrite, modified)
      }
      // Once one timestamp is fresh, later ones cannot make the Session aged.
      // Still visit every index for the independent Turn bound and copy refs.
      if (turn >= keepFrom) {
        kept.push(file)
        continue
      }
      await rm(file, { force: true })
      expiredTurns += 1
    }
    if (lastWrite > 0 && lastWrite < cutoff) {
      for (const file of kept) {
        await rm(file, { force: true })
        agedTurns += 1
      }
      kept.length = 0
    }
    for (const file of kept) survivors.add(file)
    if (kept.length === 0) await rm(directory, { recursive: true, force: true }).catch(() => {})
  }

  // Copies last, from what the surviving indexes reference plus what a live
  // capture cannot name on disk yet.
  const referenced = new Set<string>()
  for (const file of survivors) {
    try {
      const stored = JSON.parse(await readFile(file, 'utf8')) as StoredSnapshot
      for (const entry of stored.entries) {
        if (entry.side.kind === 'file') referenced.add(entry.side.digest)
      }
    } catch {
      // An unreadable index keeps no copy alive; its bytes go in this sweep.
    }
  }
  const protectedDigests = new Set([...referenced, ...keep])
  const orphanCopies = await sweepObjects(config, protectedDigests)
  return { expiredTurns, agedTurns, orphanCopies, keptDigests: protectedDigests.size }
}
