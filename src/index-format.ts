/**
 * The persisted snapshot-index format, and the one rule for reading it.
 *
 * Two halves write and read these files: the host records one index per closed
 * Turn, and the browser half later *reads* the same indexes to answer "does this
 * rewind have file snapshots" before the user commits to it. Both sides must
 * agree on the shape, on where a file lives, and on when a span may be called
 * complete — so all three live here, once.
 *
 * Nothing in this module may import a Node built-in or a host package: the
 * browser bundle includes it. That is also why the format is parsed by hand
 * rather than by a schema library: an index on disk is data this plugin did not
 * just create, and a malformed one must be **rejected**, not adopted with
 * defaults. A digest that is not a SHA-256 address would address a file outside
 * `objects/`; a `size` that is not a bounded integer would size a read; a path
 * that is not absolute would make a restore depend on the process's cwd.
 *
 * @module dsh-redo/index-format
 */

/** Content copies live here, one file per digest. */
export const OBJECTS_DIRECTORY = 'objects'

/** Per-Session Turn indexes live under this directory. */
export const INDEX_DIRECTORY = 'index'

/** The retention boundary's file name inside a Session directory. */
export const BOUNDARY_FILE = 'boundary.json'

/**
 * Inclusive byte cap on one stored copy, as a fact of the **format**.
 *
 * The user's configured `maxFileBytes` can be smaller; it cannot be larger. A
 * record naming a bigger copy is off-format, and reading it would let one
 * corrupt index ask for an unbounded allocation.
 */
export const MAX_COPY_BYTES = 64 * 1024 * 1024

/** A SHA-256 digest exactly as this store names a copy. */
const DIGEST = /^[0-9a-f]{64}$/u

/**
 * Whether one string is a digest this store could have written.
 * @param value - any candidate string.
 * @returns true for 64 lowercase hexadecimal characters.
 */
export function isDigest(value: string): boolean {
  return DIGEST.test(value)
}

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

/**
 * Why the state a path was left in after a Turn's last mutation cannot be
 * proven. Every arm is a refusal to claim the workspace still holds what the
 * Turn wrote, so a restore must not overwrite what is there now.
 */
export type AfterUnknownReason =
  /** The index predates post-mutation capture: its pre-state is readable, its result is not. */
  | 'legacy'
  /** The tool reported success but no post-write observation was attributable to it. */
  | 'unverified'
  /** The path no longer matched the version the tool reported when it was read back. */
  | 'changed'
  /** The tool execution failed, so what it left behind is unknown. */
  | 'failed'
  /** The post-write file is larger than the snapshot copy cap. */
  | 'large'
  /** The span's Turns did not form one continuous chain for this path. */
  | 'chain-broken'

/**
 * What a path held after its Turn's last mutation.
 *
 * `file` is a content digest read back while the file still carried the version
 * the tool reported after writing; `absent` is a deletion the tool reported and
 * the store confirmed; `unknown` says the store cannot prove the result and a
 * restore must not touch the path. An index written before this field existed
 * has no `after` at all, which reads as `unknown / legacy`.
 */
export type AfterSide =
  /** The Turn left the path deleted. */
  | { readonly kind: 'absent' }
  /** A stored digest of the bytes the Turn left behind. */
  | { readonly kind: 'file'; readonly digest: string; readonly size: number; readonly binary: boolean }
  /** The result cannot be proven; `reason` says why. */
  | { readonly kind: 'unknown'; readonly reason: AfterUnknownReason }

/** One path as a Turn's snapshot recorded it. */
export interface SnapshotEntry {
  /** Absolute process path the file lived at, canonicalized when captured. */
  readonly path: string
  /** What the path held before the Turn's first write to it. */
  readonly side: SnapshotSide
  /** Unix epoch milliseconds of the capture. */
  readonly at: number
  /**
   * What the path held after the Turn's last mutation of it.
   *
   * Absent only in indexes written before the store proved post-mutation state;
   * such an entry can be previewed but not used to overwrite the workspace.
   */
  readonly after?: AfterSide
}

/** One write this store could not capture, with the reason it could not. */
export interface UnrestorableWrite {
  /** The path as the execution host named it, for the report. */
  readonly path: string
  /**
   * Why no local snapshot exists for it.
   *
   * Only one reason today: the write targeted a non-local execution host, whose
   * files are not the `fs` this plugin can read. The name is kept explicit so a
   * future reason cannot be silently reported as this one.
   */
  readonly reason: 'exec-host'
}

/**
 * What one Turn's tools were allowed to change, as facts about *observation*.
 *
 * The plugin sees a file write only when a tool routes it through `ctx.fs`, and
 * it sees a tool at all only when that tool dispatches through `ctx.tools`. A
 * tool that runs a subprocess (a shell command, a ripgrep-backed search) can
 * therefore write files nothing here observes. This record is what keeps a
 * restore honest about that: every Turn states what was watched, and any
 * execution with unproven file effects is named, so a strict restore
 * refuses the span instead of certifying a state the store cannot know.
 */
export interface TurnCoverage {
  /** Whether this plugin watched the Turn from its first step. */
  readonly observedFromStart: boolean
  /**
   * Tool executions of this Turn whose file effects this store cannot observe,
   * deduplicated by tool name, in first-seen order.
   *
   * An empty list is the only value that permits a proof: every tool that ran
   * was explicitly trusted as read-only or used a recognized mutation path.
   */
  readonly opaqueTools: readonly string[]
  /**
   * This plugin's own file restore wrote in this Turn.
   *
   * Only indexes written before the plugin captured its own restore writes
   * carry `true`: current records capture those writes as ordinary mutations,
   * with a pre-state and a proven after-state, so a later, wider rewind can
   * merge through them. A legacy `true` still means the Turn's record cannot
   * describe everything it changed.
   */
  readonly selfRestored: boolean
  /**
   * A file write landed after this Turn closed, so this record cannot describe
   * everything the Turn changed. Written by the late-write downgrade.
   */
  readonly lateWrites: boolean
}

/** One Turn's captures, as persisted. */
export interface StoredSnapshot {
  /** Session the Turn belongs to. */
  readonly sessionId: string
  /** Turn number, as the session log numbered it. */
  readonly turn: number
  /** Captured paths in first-write order. */
  readonly entries: readonly SnapshotEntry[]
  /**
   * Paths this Turn wrote that it deliberately did **not** capture.
   *
   * Absent in every index written before this field existed, which is exactly
   * how an old snapshot keeps its old meaning: "nothing was known to be
   * unrestorable".
   */
  readonly unrestorable?: readonly UnrestorableWrite[]
  /**
   * What this Turn's tools could change, and what was watched.
   *
   * Absent only in indexes written before this field existed; see
   * {@link turnIssue} for how an old record is read.
   */
  readonly coverage?: TurnCoverage
  /**
   * The pre-`coverage` observation summary, read for old indexes only.
   *
   * `false` meant "watched, no tool ran", `true` meant "a tool ran", and
   * `'unknown'` meant the Turn was never watched. New indexes write
   * {@link StoredSnapshot.coverage} instead: one fact, one field.
   */
  readonly tools?: boolean | 'unknown'
}

/**
 * Why a Turn span cannot be relied on to be complete.
 *
 * `complete` means every Turn in the span states a trustworthy coverage: a
 * record whose tools could only have written through an observed intent. Any
 * other value means a strict restore must refuse, because a Turn could have
 * changed files this plugin cannot put back.
 */
export type RangeIntegrity =
  /** Every Turn in the span is accounted for. */
  | { readonly kind: 'complete' }
  /** Retention reclaimed at least one Turn of the span. */
  | { readonly kind: 'swept'; readonly detail: string }
  /** A Turn has no index, or an index that cannot prove what it changed. */
  | { readonly kind: 'unknown'; readonly detail: string }
  /** An index or boundary exists but cannot be read as this store's format. */
  | { readonly kind: 'corrupt'; readonly detail: string }

/** What one span read found, and whether it can be trusted as a whole. */
export interface SnapshotRange {
  /** Trustworthy Turn snapshots inside the span, ascending. */
  readonly snapshots: readonly StoredSnapshot[]
  /** Whether the span is proven complete. */
  readonly integrity: RangeIntegrity
  /**
   * Tools in readable Turn records whose file effects were not observed,
   * deduplicated in Turn and first-seen order.
   */
  readonly opaqueTools: readonly string[]
}

/** The session-level retention boundary, persisted before an index is deleted. */
export interface RetentionBoundary {
  /** Format version, so a future change cannot be read as this one. */
  readonly version: 1
  /** Session the boundary belongs to. */
  readonly sessionId: string
  /**
   * Turns strictly below this were reclaimed by retention.
   *
   * A span starting below it cannot be proven complete: those snapshots are
   * gone by policy, and pretending otherwise is what made a strict restore
   * report success while the workspace still held the retracted work.
   */
  readonly retainedFromTurn: number
}

/** One Session's index directory name, as it appears under `index/`. */
export function sessionDirectoryName(sessionId: string): string {
  return encodeURIComponent(sessionId)
}

/**
 * A Turn index's path relative to the store root.
 * @param sessionId - owning Session.
 * @param turn - Turn number.
 * @returns `index/<session>/<turn>.json`, with `/` as the separator both halves
 *   can build on any platform (the browser half only ever uses `/`).
 */
export function indexRelativePath(sessionId: string, turn: number): string {
  return `${INDEX_DIRECTORY}/${sessionDirectoryName(sessionId)}/${String(turn)}.json`
}

/**
 * A Session boundary's path relative to the store root.
 * @param sessionId - owning Session.
 * @returns `index/<session>/boundary.json`.
 */
export function boundaryRelativePath(sessionId: string): string {
  return `${INDEX_DIRECTORY}/${sessionDirectoryName(sessionId)}/${BOUNDARY_FILE}`
}

/**
 * A stored copy's path relative to the store root.
 * @param digest - a digest that already passed {@link isDigest}.
 * @returns `objects/<digest>`.
 */
export function objectRelativePath(digest: string): string {
  return `${OBJECTS_DIRECTORY}/${digest}`
}

/** Whether one string is an absolute path on the platform that wrote the index. */
function isAbsoluteHostPath(value: string): boolean {
  // `C:\dir`, `C:/dir` and POSIX `/dir` are the only forms a host writes. A
  // relative path would make a restore depend on the process's cwd.
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\\[^\\]|\/)/u.test(value)
}

/** One record's own session/turn coordinates are part of its identity. */
function matchesCoordinates(value: Record<string, unknown>, sessionId: string, turn: number): boolean {
  return value.sessionId === sessionId && value.turn === turn
}

/**
 * Parse one snapshot side, returning undefined for anything off-format.
 * @param value - the persisted JSON value.
 * @returns the side, or undefined when it is not exactly this store's shape.
 */
export function parseSide(value: unknown): SnapshotSide | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind === 'absent') return { kind: 'absent' }
  if (record.kind === 'masked') {
    if (record.reason !== 'large' && record.reason !== 'irregular') return undefined
    return { kind: 'masked', reason: record.reason }
  }
  if (record.kind !== 'file') return undefined
  if (typeof record.digest !== 'string' || !isDigest(record.digest)) return undefined
  if (typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0) return undefined
  if (record.size > MAX_COPY_BYTES) return undefined
  if (typeof record.binary !== 'boolean') return undefined
  return { kind: 'file', digest: record.digest, size: record.size, binary: record.binary }
}

/** Every reason an unproven post-state may carry, as a set for parsing. */
const AFTER_UNKNOWN_REASONS: ReadonlySet<string> = new Set<AfterUnknownReason>([
  'legacy', 'unverified', 'changed', 'failed', 'large', 'chain-broken',
])

/**
 * Parse one recorded post-Turn state, returning undefined for anything
 * off-format. A digest that is not a SHA-256 address or a reason outside the
 * known set is rejected rather than adopted as "unknown".
 * @param value - the persisted JSON value.
 * @returns the after side, or undefined when it is not this store's shape.
 */
export function parseAfterSide(value: unknown): AfterSide | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind === 'absent') return { kind: 'absent' }
  if (record.kind === 'unknown') {
    if (typeof record.reason !== 'string' || !AFTER_UNKNOWN_REASONS.has(record.reason)) return undefined
    return { kind: 'unknown', reason: record.reason as AfterUnknownReason }
  }
  if (record.kind !== 'file') return undefined
  if (typeof record.digest !== 'string' || !isDigest(record.digest)) return undefined
  if (typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0) return undefined
  if (record.size > MAX_COPY_BYTES) return undefined
  if (typeof record.binary !== 'boolean') return undefined
  return { kind: 'file', digest: record.digest, size: record.size, binary: record.binary }
}

/**
 * Whether two sides describe the same file state: same content digest and size,
 * or both absent. A masked side is never equal to anything, because its content
 * was never captured.
 * @param left - one side (pre-state or post-state).
 * @param right - the other side.
 * @returns true when the two describe the same state.
 */
export function sameSide(left: SnapshotSide | AfterSide, right: SnapshotSide | AfterSide): boolean {
  if (left.kind === 'absent' || right.kind === 'absent') return left.kind === right.kind
  if (left.kind === 'file' && right.kind === 'file') return left.digest === right.digest && left.size === right.size
  return false
}

/**
 * The proven post-Turn state of one entry, or undefined when the index cannot
 * prove it (no `after` field, or an `unknown` side).
 * @param entry - one stored entry.
 * @returns the trusted after side, or undefined.
 */
export function trustedAfter(entry: SnapshotEntry): Exclude<AfterSide, { readonly kind: 'unknown' }> | undefined {
  const after = entry.after
  if (after === undefined || after.kind === 'unknown') return undefined
  return after
}

/**
 * Parse one Turn coverage record.
 *
 * Every field is required: a half-written coverage is exactly the case a strict
 * restore must not read as "this Turn was watched and could only write through
 * the store".
 *
 * @param value - the persisted JSON value.
 * @returns the coverage, or undefined when it is off-format.
 */
export function parseCoverage(value: unknown): TurnCoverage | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.observedFromStart !== 'boolean') return undefined
  if (typeof record.selfRestored !== 'boolean') return undefined
  if (typeof record.lateWrites !== 'boolean') return undefined
  if (!Array.isArray(record.opaqueTools)) return undefined
  const opaqueTools: string[] = []
  for (const raw of record.opaqueTools) {
    if (typeof raw !== 'string' || raw === '') return undefined
    if (!opaqueTools.includes(raw)) opaqueTools.push(raw)
  }
  return {
    observedFromStart: record.observedFromStart,
    opaqueTools,
    selfRestored: record.selfRestored,
    lateWrites: record.lateWrites,
  }
}

/**
 * Parse one stored snapshot, accepting exactly the format this store writes.
 *
 * `undefined` means "not this store's data" — never "empty". A caller that
 * treats a rejected index as a Turn that changed nothing is the failure this
 * function exists to prevent.
 *
 * @param value - the persisted JSON value.
 * @param sessionId - the Session whose index this was.
 * @param turn - the Turn the file names.
 * @returns the snapshot, or undefined when it is off-format.
 */
export function parseStoredSnapshot(value: unknown, sessionId: string, turn: number): StoredSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (!matchesCoordinates(record, sessionId, turn)) return undefined
  if (!Array.isArray(record.entries)) return undefined
  const entries: SnapshotEntry[] = []
  const seen = new Set<string>()
  for (const raw of record.entries) {
    if (typeof raw !== 'object' || raw === null) return undefined
    const entry = raw as Record<string, unknown>
    if (typeof entry.path !== 'string' || !isAbsoluteHostPath(entry.path)) return undefined
    // One side per path: a duplicate would make the restore's choice depend on
    // the order of an array nobody validates.
    if (seen.has(entry.path)) return undefined
    seen.add(entry.path)
    if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < 0) return undefined
    const side = parseSide(entry.side)
    if (side === undefined) return undefined
    const after = entry.after === undefined ? undefined : parseAfterSide(entry.after)
    if (entry.after !== undefined && after === undefined) return undefined
    entries.push({ path: entry.path, side, at: entry.at, ...after === undefined ? {} : { after } })
  }
  const unrestorable: UnrestorableWrite[] = []
  if (record.unrestorable !== undefined) {
    if (!Array.isArray(record.unrestorable)) return undefined
    const named = new Set<string>()
    for (const raw of record.unrestorable) {
      if (typeof raw !== 'object' || raw === null) return undefined
      const write = raw as Record<string, unknown>
      if (typeof write.path !== 'string' || write.path === '') return undefined
      if (write.reason !== 'exec-host') return undefined
      if (named.has(write.path)) return undefined
      named.add(write.path)
      unrestorable.push({ path: write.path, reason: 'exec-host' })
    }
  }
  const coverage = record.coverage === undefined ? undefined : parseCoverage(record.coverage)
  if (record.coverage !== undefined && coverage === undefined) return undefined
  if (record.tools !== undefined && typeof record.tools !== 'boolean' && record.tools !== 'unknown') return undefined
  return {
    sessionId,
    turn,
    entries,
    ...unrestorable.length === 0 ? {} : { unrestorable },
    ...coverage === undefined ? {} : { coverage },
    ...record.tools === undefined ? {} : { tools: record.tools },
  }
}

/**
 * Parse one retention boundary.
 * @param value - the persisted JSON value.
 * @param sessionId - the Session whose boundary this was.
 * @returns the boundary, or undefined when it is off-format.
 */
export function parseBoundary(value: unknown, sessionId: string): RetentionBoundary | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1 || record.sessionId !== sessionId) return undefined
  if (typeof record.retainedFromTurn !== 'number') return undefined
  if (!Number.isSafeInteger(record.retainedFromTurn) || record.retainedFromTurn < 1) return undefined
  return { version: 1, sessionId, retainedFromTurn: record.retainedFromTurn }
}

/**
 * Why one Turn's record cannot be trusted as complete, or undefined when it can.
 *
 * This is the **only** place the completeness rule lives. Both halves use it, so
 * the client's "does this rewind have snapshots" answer and the host's strict
 * pre-flight can never disagree about what a span proves.
 *
 * The rule is about observation, not about `entries.length`: a Turn that wrote
 * files through an observed intent is complete, and a Turn that wrote nothing
 * through a tool that could not have hidden a write is complete too. What makes
 * a span unprovable is a write this store could not see — an opaque tool, a
 * non-observed Turn, the plugin's own restore, or a write that arrived late.
 *
 * @param stored - one Turn's parsed index.
 * @returns the reason, or undefined when the Turn is accounted for.
 */
export function turnIssue(stored: StoredSnapshot): string | undefined {
  const turn = String(stored.turn)
  const coverage = stored.coverage
  if (coverage === undefined) {
    // An index written before coverage existed states at most "no tool ran in a
    // watched Turn". Anything else cannot be concluded from it: the old field
    // said a tool ran, not whether that tool could hide a write.
    if (stored.entries.length === 0 && stored.tools === false) return undefined
    return `turn ${turn} was recorded before this plugin tracked what its tools could change,`
      + ' so the store cannot prove it left the files alone'
  }
  if (coverage.lateWrites) {
    return `turn ${turn} was written to after it closed, so its record cannot describe everything it changed`
  }
  if (!coverage.observedFromStart) {
    return `turn ${turn} was not observed from its start, so the store cannot prove it changed nothing`
  }
  if (coverage.opaqueTools.length > 0) {
    const names = coverage.opaqueTools.join(', ')
    return `turn ${turn} ran ${names}, whose file changes this store cannot see;`
      + ' those changes (terminal commands included) cannot be restored'
  }
  if (coverage.selfRestored) {
    return `turn ${turn} had its files restored by this plugin, and those writes are not in its snapshot`
  }
  return undefined
}

/** One Turn as a range read found it. */
export interface TurnRead {
  /** Turn number. */
  readonly turn: number
  /** Whether the index was read, missing, or off-format. */
  readonly state: 'ok' | 'missing' | 'corrupt'
  /** The parsed index, when `state` is `ok`. */
  readonly stored?: StoredSnapshot
}

/** A Session boundary as a range read found it. */
export type BoundaryRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'valid'; readonly boundary: RetentionBoundary }
  | { readonly kind: 'corrupt' }

/**
 * Reduce a span's per-Turn reads into the range a restore may act on.
 *
 * Pure, so both halves run it on whatever they could read: the host over real
 * files, the client over the same files fetched through its Session-scoped file
 * remote. The first problem found wins the `integrity`, because one unprovable
 * Turn is enough to make the whole span unprovable — but every trustworthy
 * snapshot is still returned, so a loose restore can do what it can and say what
 * it could not.
 *
 * @param fromTurn - first Turn of the span.
 * @param throughTurn - last closed Turn of the span.
 * @param turns - what each Turn's index read returned, in any order.
 * @param boundary - the Session's retention boundary, as read.
 * @returns the trustworthy snapshots, ascending, and the span's integrity.
 */
export function combineRange(
  fromTurn: number,
  throughTurn: number,
  turns: readonly TurnRead[],
  boundary: BoundaryRead,
): SnapshotRange {
  const byTurn = new Map<number, TurnRead>()
  for (const read of turns) byTurn.set(read.turn, read)
  let integrity: RangeIntegrity = { kind: 'complete' }
  const flag = (issue: RangeIntegrity): void => {
    if (integrity.kind === 'complete') integrity = issue
  }
  if (boundary.kind === 'corrupt') flag({ kind: 'corrupt', detail: 'the retention boundary is unreadable' })
  let start = fromTurn
  if (boundary.kind === 'valid' && fromTurn < boundary.boundary.retainedFromTurn) {
    flag({
      kind: 'swept',
      detail: `turns before ${String(boundary.boundary.retainedFromTurn)} were reclaimed by retention`,
    })
    start = boundary.boundary.retainedFromTurn
  }
  const snapshots: StoredSnapshot[] = []
  const opaqueTools: string[] = []
  for (let turn = start; turn <= throughTurn; turn += 1) {
    const read = byTurn.get(turn)
    if (read === undefined || read.state === 'missing') {
      flag({
        kind: 'unknown',
        detail: `turn ${String(turn)} has no index and the store cannot prove it changed nothing`,
      })
      continue
    }
    if (read.state === 'corrupt' || read.stored === undefined) {
      flag({ kind: 'corrupt', detail: `turn ${String(turn)}'s index is unreadable` })
      continue
    }
    snapshots.push(read.stored)
    for (const name of read.stored.coverage?.opaqueTools ?? []) {
      if (!opaqueTools.includes(name)) opaqueTools.push(name)
    }
    const issue = turnIssue(read.stored)
    if (issue !== undefined) flag({ kind: 'unknown', detail: issue })
  }
  return { snapshots, integrity, opaqueTools }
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
 * The merged **after** is the last Turn's proven post-state, but only while the
 * chain is continuous: every later Turn's captured pre-state must equal the
 * previous Turn's proven post-state. A gap means something else changed the
 * path between those Turns, so the merged after is `unknown` and the restore
 * will not overwrite it.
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
      const existing = entries.get(entry.path)
      if (existing === undefined) {
        entries.set(entry.path, entry)
        continue
      }
      // The chain is only continuous when this Turn's captured pre-state is the
      // state the previous Turn provably left behind. Anything else (a manual
      // edit, another Session, a Turn whose after was never proven) breaks it.
      const previous = existing.after
      const continuous = previous !== undefined
        && previous.kind !== 'unknown'
        && sameSide(previous, entry.side)
      const after: AfterSide = !continuous
        ? {
            kind: 'unknown',
            reason: previous === undefined
              ? 'legacy'
              : previous.kind === 'unknown' ? previous.reason : 'chain-broken',
          }
        : entry.after ?? { kind: 'unknown', reason: 'legacy' }
      entries.set(entry.path, { ...existing, after })
    }
  }
  return {
    sessionId: earliest.sessionId,
    turn: earliest.turn,
    entries: [...entries.values()],
    ...unrestorable.size === 0 ? {} : { unrestorable: [...unrestorable.values()] },
  }
}
