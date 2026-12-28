/**
 * Per-Turn capture bookkeeping for one rewind.
 *
 * The `fs/*-intent` waterfalls fire immediately before a file tool writes, so
 * this recorder sees every path a Turn is about to change and nothing else.
 * Captures are memory-resident until the Turn closes, then written as one JSON
 * index per `(session, turn)`; the bytes themselves are already in the
 * content-addressed store, so the index is small.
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
 * **Completeness is proved, not assumed.** A rewind is only safe if every Turn
 * in the retracted span is known to have no *unrestorable* work in it. Three
 * facts make that provable without a second ledger:
 *
 * - every Turn that ends while this plugin is recording writes an index, stating
 *   what its tools were allowed to change ({@link TurnCoverage}) — a file tool's
 *   write passed through an intent this plugin captured, and an execution that
 *   showed no `fs` activity at all is named so the span cannot be certified;
 * - a retention sweep persists a session-level boundary **before** deleting any
 *   index, so a Turn that had a snapshot and lost it is reported as reclaimed
 *   rather than silently dropped from the merge;
 * - closing a Turn is registered on the Session's write queue **synchronously**,
 *   so a range read either waits for that index or sees it, and a late-write
 *   downgrade cannot be overwritten by a publish that was decided earlier.
 *
 * The format itself, its parser and the completeness rule live in
 * `index-format.ts`, because the browser half reads the same files.
 *
 * @module dsh-redo/record
 */

import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  BOUNDARY_FILE, boundaryRelativePath, combineRange, indexRelativePath, INDEX_DIRECTORY, parseBoundary,
  parseStoredSnapshot, sessionDirectoryName,
  type AfterSide, type BoundaryRead, type RetentionBoundary, type SnapshotEntry, type SnapshotRange, type SnapshotSide,
  type StoredSnapshot, type TurnCoverage, type TurnRead, type UnrestorableWrite,
} from './index-format.ts'
import {
  capturePath, sweepObjects, withStoreLock,
  type CaptureOutcome, type StoreConfig,
} from './snapshot.ts'

/** Where one Session's Turn indexes live. */
function sessionDirectory(config: StoreConfig, sessionId: string): string {
  return join(config.root, ...indexRelativePath(sessionId, 0).split('/').slice(0, -1))
}

/** The index file of one Turn. */
function indexPath(config: StoreConfig, sessionId: string, turn: number): string {
  return join(config.root, ...indexRelativePath(sessionId, turn).split('/'))
}

/** The retention boundary file of one Session. */
function boundaryPath(config: StoreConfig, sessionId: string): string {
  return join(config.root, ...boundaryRelativePath(sessionId).split('/'))
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Per-session index write chains.
 *
 * Indexes and empty-Turn records must land in Turn order, and a rewind that
 * reads the range immediately after `whenIdle()` has to wait for the write the
 * Turn's own end scheduled. `whenIdle()` only proves the loop is at rest; it
 * says nothing about disk, and the host says so in `whenIdle`'s own contract.
 *
 * The chain is also the serialization point for a late-write downgrade: the
 * rewrite reads the record **inside** the chain, so it can never be based on a
 * record a later publish is about to replace.
 */
const indexWrites = new Map<string, Promise<void>>()

/** Run one index write after every write queued before it for the session. */
function queueIndexWrite<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = indexWrites.get(sessionId) ?? Promise.resolve()
  const current = (async () => {
    try {
      await previous
    } catch {
      // A failed predecessor must not stop later Turns from being recorded.
    }
    return await task()
  })()
  const tracked = current.then(() => undefined, () => undefined)
  indexWrites.set(sessionId, tracked)
  void tracked.finally(() => {
    if (indexWrites.get(sessionId) === tracked) indexWrites.delete(sessionId)
  })
  return current
}

/**
 * Wait for every index write this plugin has queued for one Session.
 *
 * Called before a range read so a Turn that just ended is not reported as a
 * missing index merely because its close has not reached the disk yet. A close
 * registers itself on this chain **before** it awaits its captures, so the wait
 * also covers a Turn whose copies are still being stored.
 *
 * @param sessionId - the Session whose writes to drain.
 */
export async function whenRecorded(sessionId: string): Promise<void> {
  const pending = indexWrites.get(sessionId)
  if (pending === undefined) return
  await pending
}

/**
 * Wait for every index write this plugin has queued, whatever the Session.
 *
 * Used when the store's writer ownership is released: a Host that exits (or
 * reloads) must not unlink its lock while a close is still writing an index the
 * next owner would then not see.
 */
export async function whenAllRecorded(): Promise<void> {
  const pending = [...indexWrites.values()]
  await Promise.all(pending.map(entry => entry.catch(() => {})))
}

/** Write one index atomically enough for a reader: same directory, then rename. */
async function writeIndexLocked(config: StoreConfig, sessionId: string, stored: StoredSnapshot): Promise<void> {
  const file = indexPath(config, sessionId, stored.turn)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${String(process.pid)}-${String(++indexStamp)}`
  try {
    await writeFile(temporary, JSON.stringify(stored), 'utf8')
    await rename(temporary, file)
  } catch (error: unknown) {
    // A failed write must not leave its own half-written file behind: the next
    // sweep would find a name it cannot read and stop collecting objects.
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Temp-file counter, so two writes of the same index in this process cannot collide. */
let indexStamp = 0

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
  /** Writes this store refused to capture, keyed by path, in refusal order. */
  private readonly unrestorable = new Map<string, UnrestorableWrite['reason']>()
  /**
   * The proven state each path was left in after its last mutation in this
   * Turn, keyed by path. The first `capture` wins for the pre-state; the last
   * `recordAfter` wins for the post-state.
   */
  private readonly afters = new Map<string, AfterSide>()
  /**
   * Digests whose copy this capture is writing or holding.
   *
   * Registered before the object write and kept until the capture stops being
   * referenced by the live set, which is what protects a copy that has no index
   * on disk yet — including during `close()`, after the capture has left the
   * open set.
   */
  private readonly held = new Set<string>()
  /**
   * Whether this Turn has stopped accepting captures.
   *
   * Set synchronously when `close()` starts. A write that reaches the recorder
   * afterwards cannot be described by the index being written, so it is counted
   * and the record is downgraded instead of silently claiming to be complete.
   */
  private sealed = false
  /** Captures that arrived after sealing; any of them makes the record incomplete. */
  private lateCaptures = 0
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

  /** Session this recorder belongs to. */
  get session(): string {
    return this.sessionId
  }

  /** Turn number this recorder belongs to. */
  get turnNumber(): number {
    return this.turn
  }

  /** Whether this recorder has stopped accepting captures. */
  get isSealed(): boolean {
    return this.sealed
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
    if (this.sealed) {
      // The index is already being written; a capture taken now would never be
      // published. Count it so the record states it is incomplete instead of
      // certifying a state this Turn has already moved past.
      this.lateCaptures += 1
      this.warn(`snapshot: a write to ${absolute} arrived after turn ${String(this.turn)} was sealed`)
      return
    }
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
   * carry bytes — an `absent` or masked side protects nothing. A digest reserved
   * for an object that is still being written counts too: the bytes are already
   * this Turn's, and the write happens under the store lock.
   *
   * @returns the digests captured so far, as a snapshot of the current set.
   */
  capturedDigests(): ReadonlySet<string> {
    const digests = new Set<string>()
    for (const side of this.sides.values()) {
      if (side.kind === 'file') digests.add(side.digest)
    }
    for (const digest of this.held) digests.add(digest)
    return digests
  }

  /**
   * The captured pre-state of one path, once its capture has settled.
   *
   * The strict restore that runs inside a retraction Turn uses this to record
   * what that Turn left behind when it did not write a path: a skipped or a
   * cancelled entry is still at the state it was captured in, and saying so
   * keeps a later, wider rewind from reading this Turn as an unknown gap.
   *
   * @param absolute - canonical absolute path the Turn captured.
   * @returns the captured side, or undefined before the capture lands.
   */
  capturedSide(absolute: string): SnapshotSide | undefined {
    return this.sides.get(absolute)
  }

  /**
   * Record a write this store cannot snapshot, so the refusal is durable.
   *
   * A write bound to a non-local execution host belongs to that host's files;
   * the local `fs` this store reads is a different filesystem, and naming the
   * target through it would either fail or — worse — read a same-named local
   * file. The path is recorded as the host named it, and the restore reports it
   * instead of pretending the Turn changed nothing.
   *
   * @param path - the target's display path, as the execution host named it.
   * @param reason - why it cannot be captured.
   */
  noteUnrestorable(path: string, reason: UnrestorableWrite['reason']): void {
    if (this.unrestorable.has(path)) return
    this.unrestorable.set(path, reason)
  }

  /**
   * Record what a path held after one mutation finished, in this Turn.
   *
   * The last write to a path in the Turn owns its after-state, so a later
   * mutation overwrites an earlier one — but an unproven result never erases a
   * proven one: a stale execution finishing late (its observed version already
   * superseded) must not turn a known result into `unknown`. Whatever is
   * recorded is still compared with the file's current content at restore
   * time, so a proven value that no longer matches the workspace is a conflict,
   * not an overwrite.
   *
   * @param absolute - canonical absolute path the tool mutated.
   * @param after - the proven post-state, or why it is unknown.
   */
  recordAfter(absolute: string, after: AfterSide): void {
    if (this.sealed) {
      // The index is already being written and cannot describe this result; the
      // same downgrade a late capture triggers applies here.
      this.lateCaptures += 1
      this.warn(`snapshot: a post-write state for ${absolute} arrived after turn ${String(this.turn)} was sealed`)
      return
    }
    if (!this.sides.has(absolute)) return
    const previous = this.afters.get(absolute)
    if (previous !== undefined && previous.kind !== 'unknown' && after.kind === 'unknown') return
    this.afters.set(absolute, after)
  }

  /**
   * Seal this Turn and write its index.
   *
   * Sealing happens before the first `await`, and the whole close — waiting for
   * captures plus writing the file — is queued on the Session's write chain at
   * the same moment, so {@link whenRecorded} covers a Turn whose copies are
   * still being stored. A reader therefore never sees "no index" for a Turn that
   * did record one.
   *
   * @param coverage - what this Turn's tools were allowed to change.
   * @returns the persisted record.
   */
  async close(coverage: TurnCoverage): Promise<StoredSnapshot> {
    this.sealed = true
    return await queueIndexWrite(this.sessionId, async () => {
      await this.settled()
      const stored = this.build(this.lateCaptures > 0 ? { ...coverage, lateWrites: true } : coverage)
      await withStoreLock(this.config, async () => {
        await writeIndexLocked(this.config, this.sessionId, stored)
      })
      // A capture that landed between the seal and here is already counted; a
      // capture that lands during the write itself is counted too, and the
      // record is rewritten rather than left certifying a shorter Turn.
      const late = this.lateCaptures
      if (late > 0 && !stored.coverage?.lateWrites) {
        const downgraded = this.build({ ...coverage, lateWrites: true })
        await withStoreLock(this.config, async () => {
          await writeIndexLocked(this.config, this.sessionId, downgraded)
        })
        return downgraded
      }
      return stored
    })
  }

  /** Build the record this Turn would persist, from what is known now. */
  private build(coverage: TurnCoverage): StoredSnapshot {
    const entries: SnapshotEntry[] = this.order.map((path) => {
      const after = this.afters.get(path)
      return {
        path,
        side: this.sides.get(path) as SnapshotSide,
        at: this.capturedAt.get(path) ?? Date.now(),
        ...after === undefined ? {} : { after },
      }
    })
    return {
      sessionId: this.sessionId,
      turn: this.turn,
      entries,
      ...this.unrestorable.size === 0
        ? {}
        : { unrestorable: [...this.unrestorable].map(([path, reason]) => ({ path, reason })) },
      coverage,
    }
  }

  private async store(absolute: string): Promise<void> {
    let outcome: CaptureOutcome
    try {
      outcome = await capturePath(absolute, this.config, (digest) => { this.held.add(digest) })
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
 * Persist one Turn that had no file tool to capture.
 *
 * The record is what makes a plain Turn provable: with no opaque execution and
 * `observedFromStart`, this plugin watched the Turn and every tool that ran
 * could only have written through an intent it captured, so "nothing changed"
 * is a fact rather than a guess.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param turn - Turn number.
 * @param coverage - what this Turn's tools were allowed to change.
 * @returns after the record is queued and written.
 */
export async function recordEmptyTurn(
  config: StoreConfig,
  sessionId: string,
  turn: number,
  coverage: TurnCoverage,
): Promise<StoredSnapshot> {
  const stored: StoredSnapshot = { sessionId, turn, entries: [], coverage }
  await queueIndexWrite(sessionId, async () => {
    await withStoreLock(config, async () => {
      await writeIndexLocked(config, sessionId, stored)
    })
  })
  return stored
}

/**
 * Downgrade one Turn's published record to "unknown".
 *
 * A write can arrive after its Turn closed — a tool that finished late, or a
 * Turn this plugin only started watching halfway through. The index already on
 * disk cannot describe that write, and a capture created now would never be
 * published, so its copies would stay protected forever. Rewriting the record
 * with `lateWrites` is the honest outcome: a strict restore then refuses the
 * span instead of certifying a state this store cannot know.
 *
 * The read and the rewrite happen **inside** the Session's write chain: a read
 * outside it can be based on a record that a queued publish is about to replace,
 * which would let the older record overwrite the downgrade.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param turn - Turn whose record is no longer trustworthy.
 * @returns after the record is rewritten, or immediately when there is none.
 */
export async function markTurnUnobserved(
  config: StoreConfig,
  sessionId: string,
  turn: number,
): Promise<void> {
  await queueIndexWrite(sessionId, async () => {
    const read = await readValidatedTurn(config, sessionId, turn)
    if (read.state === 'corrupt') {
      // An unreadable index cannot be improved by rewriting it from nothing, and
      // guessing its content would replace "corrupt" with a different lie.
      return
    }
    if (read.state === 'missing') {
      // No record yet: the Turn's close may still be queued behind this task, and
      // it will build its record from the coverage it was given. Nothing to
      // downgrade — but a record written later must not claim completeness for a
      // Turn a write escaped from, so the fact is left to that close.
      return
    }
    const stored = read.stored as StoredSnapshot
    if (stored.coverage?.lateWrites === true) return
    const coverage: TurnCoverage = stored.coverage === undefined
      // An old record cannot be upgraded into a claim; it already stays unknown
      // through {@link turnIssue}, so leave its shape alone.
      ? { observedFromStart: false, opaqueTools: [], selfRestored: false, lateWrites: true }
      : { ...stored.coverage, lateWrites: true }
    const rewritten: StoredSnapshot = { ...stored, coverage }
    await withStoreLock(config, async () => {
      await writeIndexLocked(config, sessionId, rewritten)
    })
  })
}

/**
 * Tracks Turn captures across the publish boundary and owns their sweeps.
 *
 * A capture's copies are only referenced on disk once its Turn's index is
 * written, so "open" is not the only state that must protect them. A capture
 * moves from {@link track} to {@link publish} **synchronously**, and stays in a
 * closing set until the index write settles; both sets are read by
 * {@link liveDigests}, which a sweep asks for under the store lock. There is
 * therefore no instant in which a copy is neither open nor closing nor named by
 * a published index — and a *failed* close releases the closing entry instead of
 * protecting unreachable copies forever.
 */
export class CaptureLedger {
  private readonly open = new Set<TurnCapture>()
  private readonly closing = new Set<TurnCapture>()
  private readonly config: StoreConfig

  /**
   * @param config - store root. The ledger also owns sweeps for that store.
   */
  constructor(config: StoreConfig) {
    this.config = config
  }

  /**
   * Register a recorder whose Turn is still open.
   * @param capture - the recorder created for the open Turn.
   */
  track(capture: TurnCapture): void {
    this.open.add(capture)
  }

  /**
   * Stop protecting a capture that will never close (its agent was disposed).
   * @param capture - the abandoned recorder.
   */
  forget(capture: TurnCapture): void {
    this.open.delete(capture)
    this.closing.delete(capture)
  }

  /**
   * Publish one capture's index.
   *
   * The move out of the open set and into the closing set happens before the
   * first `await`, and the closing entry is released only once the index write
   * has settled — success or failure.
   *
   * @param capture - the recorder whose Turn just ended.
   * @param coverage - what that Turn's tools were allowed to change.
   * @returns the persisted record.
   */
  async publish(capture: TurnCapture, coverage: TurnCoverage): Promise<StoredSnapshot> {
    this.open.delete(capture)
    this.closing.add(capture)
    try {
      return await capture.close(coverage)
    } finally {
      this.closing.delete(capture)
    }
  }

  /**
   * Digests open and closing captures still need. Read synchronously, because a
   * sweep calls this while holding the store lock and must not await a capture
   * that could be waiting for the same lock.
   * @returns the digests the live captures hold.
   */
  liveDigests(): ReadonlySet<string> {
    const digests = new Set<string>()
    for (const capture of this.open) {
      for (const digest of capture.capturedDigests()) digests.add(digest)
    }
    for (const capture of this.closing) {
      for (const digest of capture.capturedDigests()) digests.add(digest)
    }
    return digests
  }

  /**
   * Sweep this store's retention, protecting every live capture.
   * @param policy - the resolved retention settings.
   * @param now - epoch milliseconds, injected so the sweep is testable.
   * @returns what the sweep removed.
   */
  async sweep(
    policy: { readonly keepTurns: number, readonly keepDays: number },
    now: number = Date.now(),
  ): Promise<SweepReport> {
    return await sweepRetention(this.config, policy, now, () => this.liveDigests())
  }
}

/**
 * Read one Turn's persisted snapshot, as stored.
 *
 * Unlike the validated read, this returns whatever JSON is there — it is for
 * diagnostics and for tests that need to see a corrupt file. A restore never
 * uses it.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param turn - Turn number.
 * @returns the raw snapshot, or undefined when that Turn has no index.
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
    if (isMissing(error)) return undefined
    throw error
  }
}

/**
 * Read and validate one Turn's index. Rejects anything that is not this store's
 * format instead of trusting a partial shape: a corrupted index is exactly the
 * case a strict restore must not read as "this Turn changed nothing".
 */
async function readValidatedTurn(
  config: StoreConfig,
  sessionId: string,
  turn: number,
): Promise<TurnRead> {
  let text: string
  try {
    text = await readFile(indexPath(config, sessionId, turn), 'utf8')
  } catch (error: unknown) {
    if (isMissing(error)) return { turn, state: 'missing' }
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { turn, state: 'corrupt' }
  }
  const stored = parseStoredSnapshot(value, sessionId, turn)
  return stored === undefined ? { turn, state: 'corrupt' } : { turn, state: 'ok', stored }
}

/** Internal boundary read that keeps "absent" and "unreadable" distinct. */
async function readBoundaryState(config: StoreConfig, sessionId: string): Promise<BoundaryRead> {
  let text: string
  try {
    text = await readFile(boundaryPath(config, sessionId), 'utf8')
  } catch (error: unknown) {
    if (isMissing(error)) return { kind: 'absent' }
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { kind: 'corrupt' }
  }
  const boundary = parseBoundary(value, sessionId)
  return boundary === undefined ? { kind: 'corrupt' } : { kind: 'valid', boundary }
}

/**
 * Read one Session's retention boundary.
 * @param config - store root.
 * @param sessionId - owning Session.
 * @returns the boundary, or undefined when the Session has none (or it is unreadable).
 */
export async function readBoundary(
  config: StoreConfig,
  sessionId: string,
): Promise<RetentionBoundary | undefined> {
  const state = await readBoundaryState(config, sessionId)
  return state.kind === 'valid' ? state.boundary : undefined
}

/** Temp-file counter, so two boundary writes in this process cannot collide. */
let boundaryStamp = 0

/**
 * Persist a retention boundary **before** any index below it is deleted.
 *
 * The write is atomic (temp file then rename): a reader either sees the old
 * boundary or the new one, never a truncated file. The bound is monotonic — a
 * later sweep can reclaim more Turns but never resurrect a claim that older
 * Turns are still present.
 *
 * The caller must already hold the store lock.
 */
async function writeBoundaryLocked(
  config: StoreConfig,
  sessionId: string,
  retainedFromTurn: number,
): Promise<RetentionBoundary> {
  const existing = await readBoundary(config, sessionId)
  const retained = Math.max(existing?.retainedFromTurn ?? 1, retainedFromTurn)
  if (existing !== undefined && existing.retainedFromTurn === retained) return existing
  const boundary: RetentionBoundary = { version: 1, sessionId, retainedFromTurn: retained }
  const file = boundaryPath(config, sessionId)
  await mkdir(dirname(file), { recursive: true })
  boundaryStamp += 1
  const temporary = `${file}.tmp-${String(process.pid)}-${String(boundaryStamp)}`
  await writeFile(temporary, JSON.stringify(boundary), 'utf8')
  await rename(temporary, file)
  return boundary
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
    if (isMissing(error)) return []
    throw error
  }
  return names
    .filter(name => name.endsWith('.json') && name !== BOUNDARY_FILE)
    .map(name => Number(name.slice(0, -'.json'.length)))
    .filter(turn => Number.isSafeInteger(turn) && turn >= 0)
    .sort((a, b) => a - b)
}

/**
 * Every session id that still has at least one Turn index or boundary.
 * @param config - store root.
 * @returns the decoded directory names as session ids.
 */
export async function listSessions(config: StoreConfig): Promise<string[]> {
  const directory = join(config.root, INDEX_DIRECTORY)
  try {
    return (await readdir(directory)).map(name => decodeURIComponent(name))
  } catch (error: unknown) {
    if (isMissing(error)) return []
    throw error
  }
}

/**
 * Read every Turn of a span and say whether it can be trusted as a whole.
 *
 * Retracting an earlier message retracts every Turn after it, so the state to
 * put back is each of those Turns' pre-states merged in Turn order. The
 * completeness rule itself lives in `index-format.ts` ({@link combineRange}),
 * because the browser half computes the same answer from the same files.
 *
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param fromTurn - first Turn number of the span.
 * @param throughTurn - last closed Turn of the span.
 * @returns the trustworthy snapshots and the span's integrity.
 */
export async function readSnapshotRange(
  config: StoreConfig,
  sessionId: string,
  fromTurn: number,
  throughTurn: number,
): Promise<SnapshotRange> {
  const turns: TurnRead[] = []
  for (let turn = fromTurn; turn <= throughTurn; turn += 1) {
    turns.push(await readValidatedTurn(config, sessionId, turn))
  }
  return combineRange(fromTurn, throughTurn, turns, await readBoundaryState(config, sessionId))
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
  /**
   * Surviving indexes that could not be read.
   *
   * A single unreadable index is enough to stop the copy phase: it may name
   * copies this sweep would otherwise call unreachable, and deleting those would
   * turn a corrupt index into lost history. The next sweep that finds the store
   * healthy collects them, so the daily cost of this refusal is one deferred
   * pass, not a permanent leak.
   */
  readonly unreadableIndexes: number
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
 * The whole sweep runs under the store lock, and the live-protection callback
 * is asked for **inside** it: a Turn that publishes an object while the sweep
 * decides what to delete is then either already in the protection set or
 * blocked behind the lock, never "written but judged garbage".
 *
 * Each Session's directory is judged on **its own** surviving indexes. The
 * survivor set also holds every other Session's files, so asking whether *it* is
 * empty makes a Session's directory depend on who else happens to be on disk.
 *
 * A boundary is persisted before any index below it is deleted. Aged-out
 * Sessions keep their boundary (with no Turn indexes) while it is younger than
 * the age bound, so a later rewind of that Session is reported as reclaimed
 * rather than as a Session that never captured anything; a later sweep deletes
 * the stale directory. A missing timestamp is treated as "just written".
 *
 * An unreadable surviving index stops the copy phase for this store ({@link
 * SweepReport.unreadableIndexes}): its references are unknown, and a sweep that
 * silently treated it as "names nothing" is how a corrupt index would turn into
 * missing history.
 *
 * @param config - store root.
 * @param policy - the resolved retention settings.
 * @param now - epoch milliseconds, injected so the sweep is testable.
 * @param keep - digests an in-memory capture still holds, asked under the store
 *   lock. A Turn writes its index only when it closes, so a sweep can run while
 *   copies exist that nothing on disk names yet; they are unioned into the keep
 *   set.
 * @returns what the sweep removed.
 */
export async function sweepRetention(
  config: StoreConfig,
  policy: { readonly keepTurns: number, readonly keepDays: number },
  now: number = Date.now(),
  keep: () => ReadonlySet<string> = () => NO_DIGESTS,
): Promise<SweepReport> {
  return await withStoreLock(config, async () => await sweepLocked(config, policy, now, keep))
}

/** The sweep body; the caller holds the store lock. */
async function sweepLocked(
  config: StoreConfig,
  policy: { readonly keepTurns: number, readonly keepDays: number },
  now: number,
  keep: () => ReadonlySet<string>,
): Promise<SweepReport> {
  const cutoff = now - policy.keepDays * 24 * 60 * 60 * 1000
  /** Surviving index files, mapped to the Session that owns them. */
  const survivors = new Map<string, string>()
  let expiredTurns = 0
  let agedTurns = 0
  let unreadableIndexes = 0

  for (const sessionId of await listSessions(config)) {
    const directory = sessionDirectory(config, sessionId)
    const turns = await listTurns(config, sessionId)
    if (turns.length === 0) {
      // A directory that still carries a boundary is evidence of a reclaimed
      // range; keep it until it is older than the same age bound.
      const boundary = await readBoundary(config, sessionId)
      if (boundary !== undefined || (await existsAt(boundaryPath(config, sessionId)))) {
        let modified = now
        try {
          modified = (await stat(boundaryPath(config, sessionId))).mtimeMs
        } catch {
          // A failed stat must not delete evidence; treat it as fresh.
        }
        if (modified >= cutoff) continue
      }
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      continue
    }
    // Turn numbers ascend, so the newest allowed Turn is the cut point.
    const newest = turns[turns.length - 1] as number
    const keepFrom = Math.max(1, newest - policy.keepTurns + 1)
    let lastWrite = 0
    // Note: docs/adr/0001-performance-without-semantic-loss.md
    const kept: string[] = []
    const expired: string[] = []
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
      if (turn >= keepFrom) kept.push(file)
      else expired.push(file)
    }
    const aged = lastWrite > 0 && lastWrite < cutoff
    // Persist the reclaimed range **before** deleting any index: a reader that
    // arrives mid-sweep must see either the index or the boundary, never a gap
    // that looks like a Turn which changed nothing.
    if (expired.length > 0) await writeBoundaryLocked(config, sessionId, keepFrom)
    if (aged) await writeBoundaryLocked(config, sessionId, newest + 1)
    for (const file of expired) {
      await rm(file, { force: true })
      expiredTurns += 1
    }
    if (aged) {
      for (const file of kept) {
        await rm(file, { force: true })
        agedTurns += 1
      }
      kept.length = 0
    }
    for (const file of kept) survivors.set(file, sessionId)
    // An aged Session keeps only its boundary above; another sweep releases it
    // once the boundary itself is past the age bound.
  }

  // Copies last, from what the surviving indexes reference plus what a live
  // capture cannot name on disk yet. The callback runs under the lock.
  const referenced = new Set<string>()
  for (const [file, sessionId] of survivors) {
    const turn = Number(basename(file, '.json'))
    const read = await readIndexFile(file, sessionId, turn)
    if (read.state !== 'ok' || read.stored === undefined) {
      // Its references are unknown. Treating the file as "names nothing" is how
      // a corrupt index silently becomes missing history.
      unreadableIndexes += 1
      continue
    }
    for (const entry of read.stored.entries) {
      if (entry.side.kind === 'file') referenced.add(entry.side.digest)
    }
  }
  const protectedDigests = new Set([...referenced, ...keep()])
  if (unreadableIndexes > 0) {
    return { expiredTurns, agedTurns, orphanCopies: 0, keptDigests: protectedDigests.size, unreadableIndexes }
  }
  const orphanCopies = await sweepObjects(config, protectedDigests)
  return { expiredTurns, agedTurns, orphanCopies, keptDigests: protectedDigests.size, unreadableIndexes }
}

/** Whether a path exists at all. */
async function existsAt(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error: unknown) {
    if (isMissing(error)) return false
    throw error
  }
}

/** Read one index file by absolute path, keeping "unreadable" distinct from "empty". */
async function readIndexFile(file: string, sessionId: string, turn: number): Promise<TurnRead> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error: unknown) {
    if (isMissing(error)) return { turn, state: 'missing' }
    return { turn, state: 'corrupt' }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { turn, state: 'corrupt' }
  }
  const stored = parseStoredSnapshot(value, sessionId, turn)
  return stored === undefined ? { turn, state: 'corrupt' } : { turn, state: 'ok', stored }
}
