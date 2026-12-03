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
 * Only the envelope fields the derivation needs are named here, so a test can
 * feed plain objects and the caller can pass `SessionEvent`s unchanged.
 *
 * @module dsh-redo/client/intervals
 */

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

/**
 * Whether a seq was removed from the conversation by a rewind.
 * @param intervals - the Session's derived intervals.
 * @param seq - message seq to test.
 * @returns true when the seq sits inside one of the intervals.
 */
export function covers(intervals: readonly SupersededInterval[], seq: number): boolean {
  return intervals.some(interval => seq >= interval.from && seq <= interval.to)
}

/**
 * Collect the intervals one session's loaded events say were replaced.
 *
 * Overlapping replacements are kept apart on purpose: a second rewind shadows
 * the replacement message of the first, and both intervals stay meaningful for
 * the interval test.
 *
 * @param events - loaded session events, oldest first.
 * @returns the shadowed intervals; empty when the window holds no replacement.
 */
export function deriveIntervals(events: readonly SurfaceEventLike[]): readonly SupersededInterval[] {
  const intervals: SupersededInterval[] = []
  for (const event of events) {
    const range = rewoundRangeOf(event)
    if (range !== undefined) intervals.push(range)
  }
  return intervals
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
 * Whether the Turn holding `target` changed any file.
 *
 * Read from the window rather than asked over the wire: the shipped
 * `workspace-changes` plugin appends one `workspace/changes` event per Turn that
 * changed something, and none for a Turn that did not. That is exactly the
 * question the confirmation needs, it is already in the log, and it costs no
 * round-trip — a probe command would append a visible `command/run` card to the
 * transcript for a question the user never asked.
 *
 * It also replaces asking the Host for a count: `workspace/changes` carries only
 * the Turn number, so the UI says "files changed" instead of naming a number it
 * would have to fetch. A profile without `workspace-changes` simply never shows
 * the file choice, which degrades to the conversation-only rewind.
 *
 * @param events - loaded session events, oldest first.
 * @param target - session seq of the message being retracted.
 * @returns true when that Turn recorded a file change.
 */
export function turnChangedFiles(events: readonly SurfaceEventLike[], target: number): boolean {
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
    // The message is inside the Turn whose boundary preceded it.
    if (event.seq !== target) continue
    return turn !== undefined && hasChangesFor(events, turn)
  }
  return false
}

/**
 * Whether any `workspace/changes` event names this Turn.
 * @param events - loaded session events.
 * @param turn - the Turn to test.
 * @returns true when the recorder announced changes for it.
 */
function hasChangesFor(events: readonly SurfaceEventLike[], turn: number): boolean {
  return events.some((event) => {
    if (event.type !== 'workspace/changes') return false
    const value = (event.data as { turn?: unknown } | undefined)?.turn
    return value === turn
  })
}

/**
 * Turns that exist only to carry a retraction.
 *
 * A retraction needs an open turn+step to hold its `system/message`, so the Host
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
