/**
 * Shadowed intervals, derived from the Session's own event window.
 *
 * A rewind is a `surfaceOp: { op: 'replace', startSeq, endSeq }` append, so the
 * interval it removed is durable — the client does not have to remember which
 * messages a redo replaced. Reading it back from the log is what lets a reload
 * keep the rewind hidden: the earlier in-memory registry lost the interval on
 * every refresh, and an in-memory-only hide would resurrect the replaced
 * message on the next load.
 *
 * The same window answers the two questions a retraction has to ask before it
 * lands: how many Turns after the message would leave the screen
 * ({@link countLaterTurns}), and what can be said about the files those Turns
 * touched ({@link turnFileChanges}). Both read the surface, so a Turn an earlier
 * rewind removed neither counts as a loss nor offers its edits back.
 *
 * Only the envelope fields the derivation needs are named here, so a test can
 * feed plain objects and the caller can pass `SessionEvent`s unchanged.
 *
 * @module dsh-redo/client/intervals
 */

import { RETRACT_HOOK } from '../protocol.ts'

/** One interval a surface replacement removed from the conversation. */
export interface SupersededInterval {
  /** First shadowed seq, inclusive. */
  readonly from: number
  /** Last shadowed seq, inclusive. */
  readonly to: number
}

/** The event facts this derivation reads. */
export interface SurfaceEventLike {
  /** Durable session seq. */
  readonly seq: number
  /** Event type; only `surfaceOp` matters here. */
  readonly type: string
  /** Event payload; only turn boundaries read it. */
  readonly data?: unknown
  /** Surface marker, `'append'` or `{ op: 'replace', startSeq, endSeq }`. */
  readonly surfaceOp?: unknown
}

/**
 * Read a replace operation off one event's surface marker.
 * @param op - the raw `surfaceOp` value.
 * @returns the replaced range, or undefined for an append or a malformed marker.
 */
function replaceRangeOf(op: unknown): SupersededInterval | undefined {
  if (typeof op !== 'object' || op === null) return undefined
  const record = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown }
  if (record.op !== 'replace') return undefined
  const { startSeq, endSeq } = record
  if (typeof startSeq !== 'number' || typeof endSeq !== 'number') return undefined
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) return undefined
  // An inverted range is not a rewind; the host rejects it, so ignore it here
  // rather than hiding a stretch of history nobody rewound.
  if (endSeq < startSeq) return undefined
  return { from: startSeq, to: endSeq }
}

/**
 * Whether one event is the replacement this plugin writes.
 *
 * A rewind appends an empty `system/message`: the only node that is both
 * invisible in the Chat flow and projects no model message. Every other surface
 * replacement in the log belongs to the harness — compaction swaps an earlier
 * span for a checkpoint, a system-prompt refresh swaps the head, pruning and
 * context injection swap single nodes — and all of those carry content. Reading
 * their markers as rewinds hid ordinary Turns and blanked the transcript.
 *
 * @param event - one event.
 * @returns whether the event is this plugin's replacement.
 */
function isRedoRewrite(event: SurfaceEventLike): boolean {
  if (event.type !== 'system/message') return false
  const content = (event.data as { message?: { content?: unknown } } | undefined)?.message?.content
  return Array.isArray(content) && content.length === 0
}

/**
 * The interval one event removed, when the event is a rewind of this plugin's.
 * @param event - one event.
 * @returns the replaced range, or undefined for an append, a harness
 *   replacement, or a malformed marker.
 */
function rewoundRangeOf(event: SurfaceEventLike): SupersededInterval | undefined {
  return isRedoRewrite(event) ? replaceRangeOf(event.surfaceOp) : undefined
}

// Only arrays produced here are indexed: callers may change their own mutable
// arrays between queries. Weak keys keep old event windows collectible.
// Note: docs/adr/0001-performance-without-semantic-loss.md
const INTERVAL_INDEXES = new WeakMap<readonly SupersededInterval[], readonly SupersededInterval[]>()

/**
 * Whether a seq was removed from the conversation by a rewind.
 * @param intervals - the Session's derived intervals.
 * @param seq - message seq to test.
 * @returns true when the seq sits inside one of the intervals.
 */
export function covers(intervals: readonly SupersededInterval[], seq: number): boolean {
  const indexed = INTERVAL_INDEXES.get(intervals)
  if (indexed === undefined) return intervals.some(interval => seq >= interval.from && seq <= interval.to)
  let low = 0
  let high = indexed.length
  while (low < high) {
    const middle = low + ((high - low) >>> 1)
    if ((indexed[middle] as SupersededInterval).from <= seq) low = middle + 1
    else high = middle
  }
  const interval = indexed[low - 1]
  return interval !== undefined && seq <= interval.to
}

/** Replacements in log order and by the event seq published in a successful command outcome. */
export interface RewindIndex {
  readonly intervals: readonly SupersededInterval[]
  readonly bySource: ReadonlyMap<number, SupersededInterval>
}

/**
 * Collect the intervals one session's loaded events say were replaced.
 *
 * Overlapping replacements are kept apart on purpose: a second rewind shadows
 * the replacement message of the first, and both intervals stay meaningful for
 * the interval test.
 *
 * @param events - loaded session events, oldest first.
 * @returns both views of the same intervals, built in one window pass.
 */
export function deriveRewinds(events: readonly SurfaceEventLike[]): RewindIndex {
  const intervals: SupersededInterval[] = []
  const bySource = new Map<number, SupersededInterval>()
  for (const event of events) {
    const range = rewoundRangeOf(event)
    if (range === undefined) continue
    intervals.push(range)
    bySource.set(event.seq, range)
  }
  if (intervals.length > 1) {
    // Keep the public markers and their order intact, but answer coverage from
    // their sorted union. Thousands of rewinds no longer cost a full scan for
    // every surface row.
    const merged: SupersededInterval[] = []
    for (const interval of [...intervals].sort((left, right) => left.from - right.from)) {
      const previous = merged[merged.length - 1]
      if (previous === undefined || interval.from > previous.to) merged.push(interval)
      else if (interval.to > previous.to) merged[merged.length - 1] = { from: previous.from, to: interval.to }
    }
    INTERVAL_INDEXES.set(intervals, merged)
  }
  return { intervals, bySource }
}

/** The shadowed intervals alone, for callers that only need surface coverage. */
export function deriveIntervals(events: readonly SurfaceEventLike[]): readonly SupersededInterval[] {
  return deriveRewinds(events).intervals
}

/**
 * Read the turn number out of a turn boundary event.
 * @param event - one event.
 * @returns the turn number, or undefined when the event is not a boundary.
 */
function turnOf(event: SurfaceEventLike): number | undefined {
  if (event.type !== 'turn/start' && event.type !== 'turn/end') return undefined
  const value = (event.data as { turn?: unknown } | undefined)?.turn
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/**
 * Read the Turn an event names in its own payload.
 *
 * The Host resolves a row's Turn from this first and only then from the open
 * boundary (`payloadCoordinates` in `ui-conversation`'s location index), so a
 * window that pages in mid-Turn still knows which Turn a row belongs to. `null`
 * means "session-level", which the Host renders with no `data-chat-turn`.
 *
 * @param event - one event.
 * @returns the Turn the payload names, `null` for a session-level event, or
 *   undefined when the payload names none and the boundary decides.
 */
function payloadTurnOf(event: SurfaceEventLike): number | null | undefined {
  const value = (event.data as { turn?: unknown } | undefined)?.turn
  if (value === null) return null
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Resolve one row's Turn: its own payload first, then the open boundary.
 *
 * This is the Host's own rule (`payloadCoordinates`), and it has to be one rule
 * here rather than three: every question below is "which Turn does this row
 * belong to", and a second reading would let the client hide, count or restore
 * Turns the Host had placed somewhere else. `null` is the Host's session-level
 * marker — such a row renders outside every Turn — so it must not fall back to
 * the boundary, or a rewound notice would hide a Turn the Host never attributed
 * it to.
 *
 * @param event - one event.
 * @param open - the Turn the last `turn/start` opened, if the window holds it.
 * @returns the Turn holding the row, or undefined for a session-level row.
 */
function rowTurnOf(event: SurfaceEventLike, open: number | undefined): number | undefined {
  const declared = payloadTurnOf(event)
  if (declared === null) return undefined
  return declared ?? open
}

/**
 * The Turn holding one seq, read off the window.
 *
 * The retraction the client is about to ask for is targeted by seq, while every
 * rule below is about Turns, so this is the bridge between the two. Resolution
 * follows {@link rowTurnOf}: the payload first, then the boundary.
 *
 * @param events - loaded session events, oldest first.
 * @param seq - session seq to place.
 * @returns the Turn holding it, or undefined when the window never held it.
 */
export function turnHolding(events: readonly SurfaceEventLike[], seq: number): number | undefined {
  let open: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = turnOf(event)
      continue
    }
    if (event.type === 'turn/end') {
      open = undefined
      continue
    }
    if (event.seq === seq) return rowTurnOf(event, open)
  }
  return undefined
}

/**
 * The Turns that still hold a surface node no rewind covered.
 *
 * This is what the transcript still shows: a Turn whose every surface node sits
 * inside one of this plugin's intervals is already gone, and one left with a
 * node outside them is what the user can see and point at. Only surface events
 * count — boundaries and log-only rows (`workspace/changes`, a `command/run`
 * card) say nothing about what renders.
 *
 * @param events - loaded session events, oldest first.
 * @param intervals - the Session's derived intervals.
 * @returns the Turn numbers still on the surface.
 */
function liveTurns(
  events: readonly SurfaceEventLike[],
  intervals: readonly SupersededInterval[],
): ReadonlySet<number> {
  const live = new Set<number>()
  let open: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = turnOf(event)
      continue
    }
    if (event.type === 'turn/end') {
      open = undefined
      continue
    }
    if (event.surfaceOp === undefined) continue
    if (covers(intervals, event.seq)) continue
    const turn = rowTurnOf(event, open)
    if (turn !== undefined) live.add(turn)
  }
  return live
}

/**
 * What the loaded window can say about file changes in a retraction span.
 *
 * Two facts matter before a retraction and they are not the same one: whether
 * the span changed files at all, and whether this plugin holds usable snapshots
 * for it. Only the first is derivable here, and only partly.
 */
export type FileChangeEvidence =
  /** A live Turn in the span recorded a file change. */
  | 'changed'
  /**
   * The span ran no tool, so it cannot have changed a file.
   *
   * A model changes a file by calling a tool; a span with no tool activity has
   * no way to reach the workspace. This is a proof, not an absence of evidence —
   * which is what separates it from {@link 'unknown'}.
   */
  | 'none'
  /**
   * The window cannot answer.
   *
   * `workspace-changes` writes one `workspace/changes` event per Turn that
   * changed something and none otherwise, so a missing card *used* to look like
   * "unchanged". It no longer does: its recorder runs a git command with a
   * 3-second timeout, and a timeout writes no event at all. Absence therefore
   * cannot prove the negative, and saying so is the honest answer — the caller
   * keeps its confirmation and its restore entry, and the Host's own strict
   * pre-flight decides what can actually be restored.
   */
  | 'unknown'

/** Per-Turn facts the file-change derivation reads. */
interface TurnFacts {
  /** Whether the window holds this Turn's opening boundary. */
  started: boolean
  /** Whether a `workspace/changes` event named this Turn. */
  recorded: boolean
  /** Whether a tool ran in this Turn, which is the only way a file can change. */
  tool: boolean
}

/**
 * Collect the per-Turn file facts the file-change derivation needs.
 *
 * Attributed the way the Host attributes a row (see {@link rowTurnOf}), so a
 * Turn that is only partly loaded is attributed the same way it renders.
 *
 * @param events - loaded session events, oldest first.
 * @returns every Turn the window names, with its facts.
 */
function turnFacts(events: readonly SurfaceEventLike[]): ReadonlyMap<number, TurnFacts> {
  const facts = new Map<number, TurnFacts>()
  const factOf = (turn: number): TurnFacts => {
    const existing = facts.get(turn)
    if (existing !== undefined) return existing
    const created: TurnFacts = { started: false, recorded: false, tool: false }
    facts.set(turn, created)
    return created
  }
  let open: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = turnOf(event)
      if (open !== undefined) factOf(open).started = true
      continue
    }
    if (event.type === 'turn/end') {
      open = undefined
      continue
    }
    const turn = rowTurnOf(event, open)
    if (turn === undefined) continue
    const fact = factOf(turn)
    // The shipped recorder writes one of these per Turn that changed a file.
    if (event.type === 'workspace/changes') fact.recorded = true
    // A tool call is the only mechanism by which a Turn can touch a file, so
    // seeing one turns "nothing here" into "cannot tell".
    else if (event.type.startsWith('tool/')) fact.tool = true
  }
  return facts
}

/**
 * What the span a retraction removes can say about file changes.
 *
 * The span is the Turn holding the message **and every later live Turn**, which
 * is what the retraction and its restore both cover.
 *
 * @param events - loaded session events, oldest first.
 * @param target - session seq of the message being retracted.
 * @returns the evidence: a recorded change, a proof that no tool ran, or unknown.
 */
export function turnFileChanges(
  events: readonly SurfaceEventLike[],
  target: number,
): FileChangeEvidence {
  const turn = turnHolding(events, target)
  if (turn === undefined) return 'unknown'
  const facts = turnFacts(events)
  const live = liveTurns(events, deriveIntervals(events))
  // The target's own Turn plus every later one still on the surface; a Turn an
  // earlier rewind removed is not this retraction's to undo.
  const span = [turn, ...[...live].filter(value => value > turn)]
  let sawTools = false
  for (const value of span) {
    const fact = facts.get(value)
    // A window that pages mid-Turn cannot see the tools it already ran, so its
    // verdict is unknown rather than "none".
    if (fact === undefined || !fact.started) return 'unknown'
    if (fact.recorded) return 'changed'
    if (fact.tool) sawTools = true
  }
  return sawTools ? 'unknown' : 'none'
}

/**
 * How many Turns a retraction of `target` would take off the transcript.
 *
 * The confirmation says "the N turns after this message will leave the
 * context", and N is counted in Turns rather than in messages: a goal round and
 * a notice-woken Turn render no `user` cell, so counting this plugin's own
 * bubbles would under-report what the user is about to lose and the promise in
 * the wording would be wrong.
 *
 * "Still visible" is the same test the hiding rule uses — at least one surface
 * node outside every interval — minus the Turns that exist only to carry a
 * replacement. A Turn an earlier rewind removed is already gone, so it is not
 * part of what this retraction costs.
 *
 * @param events - loaded session events, oldest first.
 * @param target - session seq of the message being retracted.
 * @returns the number of Turns after it that are still on the surface, or
 *   `undefined` when the window does not hold `target` — not 0, because a count
 *   that could not be computed must read as "unknown" rather than promise that
 *   nothing after the message is lost.
 */
export function countLaterTurns(
  events: readonly SurfaceEventLike[],
  target: number,
): number | undefined {
  const turn = turnHolding(events, target)
  if (turn === undefined) return undefined
  const retractions = new Set(deriveRetractionTurns(events))
  let count = 0
  for (const value of liveTurns(events, deriveIntervals(events))) {
    if (value <= turn) continue
    if (retractions.has(value)) continue
    count += 1
  }
  return count
}

/**
 * Whether a `turn/end` closed the Turn because the retraction hook aborted it.
 *
 * A retraction that cannot land — the file restore was refused, the target had
 * gone stale — closes its Turn with this cause *before* writing anything, so the
 * Turn leaves no surface node behind. The cause is durable, which is the only
 * reason a failed retraction can be told apart from a Turn the human stopped:
 * both are `kind: 'aborted'`, and hiding every aborted Turn would erase the
 * answer the user stopped watching.
 *
 * @param event - one event.
 * @returns whether this is a retraction Turn's aborted close.
 */
function abortedByRetractHook(event: SurfaceEventLike): boolean {
  if (event.type !== 'turn/end') return false
  const reason = (event.data as { reason?: unknown } | undefined)?.reason
  if (typeof reason !== 'object' || reason === null) return false
  const ended = reason as { kind?: unknown; reason?: unknown }
  if (ended.kind !== 'aborted') return false
  const cause = ended.reason as { kind?: unknown; reason?: unknown } | undefined
  return typeof cause === 'object' && cause !== null
    && cause.kind === 'hook' && cause.reason === RETRACT_HOOK
}

/**
 * The Turn numbers that have to leave the screen.
 *
 * A rewind removes a span from the model context, and a Turn the rewind reached
 * into has no place in the transcript any more. Hiding used to start from this
 * plugin's own `user` cell, so a Turn only ever left the screen when one of its
 * messages rendered through that cell — and upstream builds a `user` node only
 * for a `user/message` whose `source.kind` is `user`. A goal round
 * (`source.kind === 'goal'`) renders no cell of this plugin's, so a rewind from
 * the first message left every later goal round on screen while the model had
 * already forgotten it.
 *
 * The answer is read from the rewind's own range in the log instead of from what
 * happened to render: a Turn leaves when one of its surface nodes sits inside a
 * rewound interval. Only surface events count, because the range names surface
 * nodes — a boundary event that happens to fall inside it says nothing about
 * what the rewind removed from that Turn. The Turn that carries the replacement
 * and the new message keeps the replacement outside every interval, so it stays.
 *
 * Two shapes with no interval to read leave as well:
 *
 * - A Turn that exists only to carry a replacement (see
 *   {@link deriveRetractionTurns}): the Chat flow renders its process row and
 *   usage tail anyway, which would leave an empty 「已完成」 line above the
 *   replacement.
 * - A retraction Turn that closed aborted under {@link RETRACT_HOOK}: the
 *   retraction was refused, so it wrote no replacement at all and its process
 *   row would hang above nothing. Its durable cancel cause is the only trace it
 *   left (see {@link abortedByRetractHook}).
 *
 * @param events - loaded session events, oldest first.
 * @param intervals - optional markers already derived from the same window.
 * @returns the Turn numbers to hide, ascending; empty when nothing was rewound.
 */
export function deriveHiddenTurns(
  events: readonly SurfaceEventLike[],
  intervals: readonly SupersededInterval[] = deriveIntervals(events),
): readonly number[] {
  const hidden = new Set<number>()
  // One pass: every covered surface row is already in hand, so resolving each
  // Turn as the walk passes it costs nothing extra. The retraction Turn needs
  // its own check because it never wrote a surface event.
  let open: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = turnOf(event)
      continue
    }
    if (event.type === 'turn/end') {
      open = undefined
      if (abortedByRetractHook(event)) {
        const turn = turnOf(event)
        if (turn !== undefined) hidden.add(turn)
      }
      continue
    }
    if (event.surfaceOp === undefined) continue
    if (!covers(intervals, event.seq)) continue
    // The row's own Turn, resolved the way the Host resolves the attribute the
    // DOM carries; a session-level row has no Turn to hide.
    const turn = rowTurnOf(event, open)
    if (turn !== undefined) hidden.add(turn)
  }
  for (const turn of deriveRetractionTurns(events)) hidden.add(turn)
  return [...hidden].sort((left, right) => left - right)
}

/**
 * Turns that exist only to carry a retraction.
 *
 * A retraction needs an open turn+step to hold its `system/message`, so the loop
 * opens one that carries nothing else. The Chat flow still renders that turn's
 * process row and usage tail, which would leave an empty 「已完成」 line above the
 * replacement. A turn with a replacement but no human message is exactly that
 * turn — no prompt ever reaches the model for it.
 *
 * @param events - loaded session events, oldest first.
 * @returns the turn numbers to hide; empty when none exist.
 */
export function deriveRetractionTurns(events: readonly SurfaceEventLike[]): readonly number[] {
  const prompted = new Set<number>()
  const replaced = new Set<number>()
  let turn: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = turnOf(event)
      continue
    }
    if (event.type === 'turn/end') {
      turn = undefined
      continue
    }
    if (turn === undefined) continue
    if (event.type === 'user/message') prompted.add(turn)
    else if (rewoundRangeOf(event) !== undefined) replaced.add(turn)
  }
  return [...replaced].filter(value => !prompted.has(value))
}

