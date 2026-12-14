/**
 * Regression net for the client-side interval derivation.
 *
 * A rewound message has to leave the transcript, and the only durable record of
 * what a rewind removed is the `surfaceOp: { op: 'replace' }` marker on the
 * replacement event. These tests pin that reading: which markers count, which
 * messages they cover, and that a reload rebuilds the same answer from the log
 * alone — no client-side memory involved.
 *
 * Not every replacement is a rewind. The harness rewrites its own surface too —
 * compaction swaps an earlier span for a checkpoint, a system-prompt refresh
 * swaps the head — and those ranges contain ordinary user messages. Counting
 * every marker hid whole Turns and blanked the transcript, so a replacement
 * counts only when it is the one this plugin writes: an empty `system/message`.
 *
 * The range is inclusive on both ends on purpose. `endSeq` names the last
 * shadowed surface node, and the row for that node has to disappear too; treating
 * it as an exclusive bound would leave exactly one orphan message on screen,
 * which is the bug this whole path exists to avoid.
 *
 * The same window answers what a retraction costs: how many Turns after the
 * message are still on the surface (`countLaterTurns`, counted in Turns so a
 * goal round is not dropped from the count) and whether any of them touched the
 * workspace (`turnFileChanges`, which is what offers the file restore).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  countLaterTurns, covers, deriveIntervals, deriveRetractionTurns, turnFileChanges,
  type SurfaceEventLike,
} from '../src/client/intervals.ts'

/** One event as the client's event window hands it over. */
function at(seq: number, type: string, surfaceOp?: unknown, data?: unknown): SurfaceEventLike {
  return {
    seq,
    type,
    ...surfaceOp === undefined ? {} : { surfaceOp },
    ...data === undefined ? {} : { data },
  }
}

/** The marker a rewind appends. */
function rewind(startSeq: number, endSeq: number) {
  return { op: 'replace', startSeq, endSeq }
}

/** The replacement payload this plugin writes: an empty system node. */
const EMPTY_SYSTEM = {
  turn: 1,
  step: 1,
  message: { id: 'replacement', role: 'system', source: { kind: 'system-prompt' }, content: [] },
}

/** The replacement this plugin writes, as a whole event. */
function rewrite(seq: number, startSeq: number, endSeq: number): SurfaceEventLike {
  return at(seq, 'system/message', rewind(startSeq, endSeq), EMPTY_SYSTEM)
}

/** A compaction checkpoint: a user node with a summary, citing an earlier span. */
function checkpoint(seq: number, startSeq: number, endSeq: number): SurfaceEventLike {
  return at(seq, 'user/message', rewind(startSeq, endSeq), {
    id: 'checkpoint',
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'c' },
    content: [{ type: 'text', text: 'summary of the earlier conversation' }],
  })
}

/** A harness system-prompt refresh: a system node carrying the new prompt. */
function promptRefresh(seq: number, startSeq: number, endSeq: number): SurfaceEventLike {
  return at(seq, 'system/message', rewind(startSeq, endSeq), {
    turn: 1,
    step: 1,
    message: { id: 'prompt', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'new prompt' }] },
  })
}

/** A Turn boundary, as the Host writes it. */
function turnStart(seq: number, turn: number): SurfaceEventLike {
  return at(seq, 'turn/start', undefined, { turn })
}

/** The close of a Turn. */
function turnEnd(seq: number, turn: number): SurfaceEventLike {
  return at(seq, 'turn/end', undefined, { turn })
}

/** A message the composer sent: upstream renders it as a `user` cell. */
function human(seq: number, turn: number): SurfaceEventLike {
  return at(seq, 'user/message', 'append', {
    turn, source: { kind: 'user', rpcId: `rpc-${seq}` }, content: [{ type: 'text', text: 'hello' }],
  })
}

/** A goal round: a `user/message` upstream renders as no `user` cell at all. */
function goal(seq: number, turn: number): SurfaceEventLike {
  return at(seq, 'user/message', 'append', {
    turn,
    source: { kind: 'goal', goalId: 'g', revision: 1, round: turn },
    content: [{ type: 'text', text: '<goal_round>' }],
  })
}

/** An answer, so the Turn has a surface node a rewind can cover. */
function answer(seq: number, turn: number): SurfaceEventLike {
  return at(seq, 'assistant/message', 'append', {
    turn, step: 1, message: { id: `answer-${seq}`, role: 'assistant', content: [] },
  })
}

/** The replacement this plugin writes, inside the Turn that carries it. */
function rewriteIn(seq: number, turn: number, startSeq: number, endSeq: number): SurfaceEventLike {
  return at(seq, 'system/message', rewind(startSeq, endSeq), { ...EMPTY_SYSTEM, turn })
}

test('reads the interval a rewind shadowed', () => {
  const intervals = deriveIntervals([
    at(1, 'user/message', 'append'),
    at(2, 'assistant/message', 'append'),
    rewrite(3, 1, 2),
    at(4, 'user/message', 'append'),
  ])
  assert.deepEqual(intervals, [{ from: 1, to: 2 }])
})

test('keeps every rewind in the window, including one that shadows the last replacement', () => {
  const intervals = deriveIntervals([
    at(1, 'user/message', 'append'),
    at(2, 'assistant/message', 'append'),
    rewrite(3, 1, 2),
    at(4, 'assistant/message', 'append'),
    rewrite(5, 3, 4),
  ])
  assert.deepEqual(intervals, [{ from: 1, to: 2 }, { from: 3, to: 4 }])
})

test('a compaction checkpoint over earlier messages is not a rewind', () => {
  // Compaction replaces an earlier span that holds real prompts. Hiding those
  // Turns blanked the whole transcript.
  const intervals = deriveIntervals([
    at(13, 'user/message', 'append'),
    at(22, 'assistant/message', 'append'),
    checkpoint(32, 13, 22),
  ])
  assert.deepEqual(intervals, [])
})

test('a system-prompt refresh is not a rewind', () => {
  const intervals = deriveIntervals([
    at(13, 'user/message', 'append'),
    at(22, 'assistant/message', 'append'),
    promptRefresh(32, 13, 22),
  ])
  assert.deepEqual(intervals, [])
})

test('ignores events that never shadowed anything', () => {
  const intervals = deriveIntervals([
    at(1, 'turn/start'),
    at(2, 'user/message', 'append'),
    at(3, 'assistant/message', 'append'),
    at(4, 'tool/call'),
  ])
  assert.deepEqual(intervals, [])
})

test('ignores a surface marker it cannot read as a replace', () => {
  const intervals = deriveIntervals([
    at(1, 'system/message', { op: 'append', startSeq: 0, endSeq: 0 }, EMPTY_SYSTEM),
    at(2, 'system/message', { op: 'replace' }, EMPTY_SYSTEM),
    at(3, 'system/message', { op: 'replace', startSeq: '1', endSeq: 2 }, EMPTY_SYSTEM),
    at(4, 'system/message', { op: 'replace', startSeq: 5, endSeq: 4 }, EMPTY_SYSTEM),
    at(5, 'system/message', null, EMPTY_SYSTEM),
    at(6, 'system/message', 7, EMPTY_SYSTEM),
  ])
  assert.deepEqual(intervals, [])
})

test('covers the shadowed seqs and nothing outside them', () => {
  const intervals = deriveIntervals([rewrite(3, 1, 2)])
  assert.equal(covers(intervals, 0), false)
  assert.equal(covers(intervals, 1), true)
  assert.equal(covers(intervals, 2), true)
  assert.equal(covers(intervals, 3), false)
  assert.equal(covers(intervals, 4), false)
})

test('a Turn that holds only a replacement is reported as a retraction Turn', () => {
  const events = [
    at(1, 'turn/start', undefined, { turn: 1 }),
    at(2, 'user/message', 'append'),
    at(3, 'assistant/message', 'append'),
    at(4, 'turn/end', undefined, { turn: 1 }),
    // The retraction: a Turn opened only to carry the replacement.
    at(5, 'turn/start', undefined, { turn: 2 }),
    rewrite(6, 2, 3),
    at(7, 'turn/end', undefined, { turn: 2 }),
  ]
  assert.deepEqual(deriveRetractionTurns(events), [2])
})

test('a Turn that answered a prompt is never a retraction Turn', () => {
  const events = [
    at(1, 'turn/start', undefined, { turn: 1 }),
    at(2, 'user/message', 'append'),
    rewrite(3, 1, 2),
    at(4, 'turn/end', undefined, { turn: 1 }),
  ]
  assert.deepEqual(deriveRetractionTurns(events), [])
})

test('a harness replacement never makes its Turn a retraction Turn', () => {
  const events = [
    at(1, 'turn/start', undefined, { turn: 2 }),
    checkpoint(2, 13, 22),
    at(3, 'turn/end', undefined, { turn: 2 }),
  ]
  assert.deepEqual(deriveRetractionTurns(events), [])
})

test('a replacement outside any Turn is not a retraction Turn', () => {
  const events = [rewrite(1, 1, 1)]
  assert.deepEqual(deriveRetractionTurns(events), [])
})

test('a reload rebuilds the same intervals from the window alone', () => {
  // The same event list twice: nothing is stored between the calls, so the
  // second read can only succeed if the log is the whole source of truth.
  const window = [
    at(1, 'user/message', 'append'),
    at(2, 'assistant/message', 'append'),
    rewrite(3, 1, 2),
    at(4, 'assistant/message', 'append'),
  ]
  const first = deriveIntervals(window)
  const second = deriveIntervals(window)
  assert.deepEqual(second, first)
  assert.equal(covers(second, 2), true)
})

// ---------------------------------------------------------------------------
// turnFileChanges: what can be said about files in a retraction span
// ---------------------------------------------------------------------------

test('a turn that recorded a workspace change is reported as changing files', () => {
  const window = [
    at(1, 'turn/start', undefined, { turn: 7 }),
    at(2, 'user/message', 'append'),
    at(3, 'workspace/changes', undefined, { turn: 7 }),
    at(4, 'turn/end', undefined, { turn: 7 }),
  ]
  assert.equal(turnFileChanges(window, 2), 'changed')
})

// The old answer here was `false`, from reading "no `workspace/changes` card" as
// "no file changed". That inference died with the recorder's 3-second git
// timeout: a timed-out probe writes no card, so an absent card proves nothing.
// What *is* provable is a span that ran no tool at all — a model cannot reach a
// file without one — and that is what still keeps the one-click path.
test('a turn that ran no tool at all provably changed no files', () => {
  const window = [
    at(1, 'turn/start', undefined, { turn: 7 }),
    at(2, 'user/message', 'append'),
    at(3, 'turn/end', undefined, { turn: 7 }),
  ]
  assert.equal(turnFileChanges(window, 2), 'none')
})

test('a turn that ran a tool without a changes card is unknown, not clean', () => {
  // A shell-only commit, or a recorder whose git probe timed out: both leave a
  // tool in the log and no card, and neither may skip the file choice.
  const window = [
    at(1, 'turn/start', undefined, { turn: 7 }),
    at(2, 'user/message', 'append'),
    at(3, 'tool/result', 'append', { turn: 7 }),
    at(4, 'turn/end', undefined, { turn: 7 }),
  ]
  assert.equal(turnFileChanges(window, 2), 'unknown')
})

test('a change recorded for another turn does not count', () => {
  const window = [
    at(1, 'turn/start', undefined, { turn: 6 }),
    at(2, 'user/message', 'append'),
    at(3, 'workspace/changes', undefined, { turn: 6 }),
    at(4, 'turn/end', undefined, { turn: 6 }),
    at(5, 'turn/start', undefined, { turn: 7 }),
    at(6, 'user/message', 'append'),
    at(7, 'turn/end', undefined, { turn: 7 }),
  ]
  assert.equal(turnFileChanges(window, 6), 'none', 'turn 7 ran no tool')
  assert.equal(turnFileChanges(window, 2), 'changed', 'turn 6 did change files')
})

test('an unknown seq is reported as unknown rather than clean', () => {
  const window = [
    at(1, 'turn/start', undefined, { turn: 1 }),
    at(2, 'user/message', 'append'),
    at(3, 'workspace/changes', undefined, { turn: 1 }),
  ]
  assert.equal(turnFileChanges(window, 99), 'unknown')
})

test('a window that pages in mid-turn is unknown, not clean', () => {
  // The Turn's `turn/start` is not loaded, so the tools it ran before the page
  // began are invisible — and a "none" here would silently skip the restore.
  const window = [
    at(4, 'user/message', 'append', { turn: 7 }),
    at(5, 'turn/end', undefined, { turn: 7 }),
  ]
  assert.equal(turnFileChanges(window, 4), 'unknown')
})

test('a later turn that changed files offers the file choice too', () => {
  // The restore covers every Turn from the target onward, so the choice has to
  // appear when any of those Turns touched the workspace — not only when the
  // Turn holding the message did. Otherwise the most expensive loss (the later
  // Turns' edits) would be restored without the user ever being told.
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
    turnStart(4, 4),
    human(5, 4),
    at(6, 'workspace/changes', undefined, { turn: 4 }),
    answer(7, 4),
    turnEnd(8, 4),
  ]
  assert.equal(turnFileChanges(window, 2), 'changed', 'the target Turn changed nothing, the Turn after it did')
  assert.equal(turnFileChanges(window, 5), 'changed', 'its own Turn changed files')
})

test('a later turn an earlier rewind removed does not offer the file choice', () => {
  // Turn 4 changed files, then a rewind removed it from the conversation. The
  // restore may only put back what the current surface still holds, so a Turn
  // that is already off the screen must not claim its edits back.
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
    turnStart(4, 4),
    human(5, 4),
    at(6, 'workspace/changes', undefined, { turn: 4 }),
    answer(7, 4),
    turnEnd(8, 4),
    turnStart(9, 5),
    rewriteIn(10, 5, 5, 7),
    human(11, 5),
    turnEnd(12, 5),
  ]
  assert.equal(turnFileChanges(window, 2), 'none', 'every surface node of Turn 4 is inside the interval')
})

// ---------------------------------------------------------------------------
// countLaterTurns: how many Turns a retraction takes with it
// ---------------------------------------------------------------------------

test('a later goal turn counts as a turn the retraction would drop', () => {
  // A goal round renders no `user` cell, so counting this plugin's own bubbles
  // under-reports: the confirmation would promise to drop one turn and drop two.
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
    turnStart(4, 4),
    goal(5, 4),
    answer(6, 4),
    turnEnd(7, 4),
    turnStart(8, 5),
    human(9, 5),
    turnEnd(10, 5),
  ]
  assert.equal(countLaterTurns(window, 2), 2)
})

test('a later turn an earlier rewind removed is not counted', () => {
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
    turnStart(4, 4),
    human(5, 4),
    answer(6, 4),
    turnEnd(7, 4),
    turnStart(8, 5),
    rewriteIn(9, 5, 5, 6),
    human(10, 5),
    turnEnd(11, 5),
  ]
  assert.equal(countLaterTurns(window, 2), 1, 'only Turn 5 is still on screen')
})

test('a later turn holding nothing but a replacement is not counted', () => {
  // A retraction Turn carries no conversation: promising to drop it would make
  // the confirmation lie about what the user loses.
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
    turnStart(4, 4),
    rewriteIn(5, 4, 2, 2),
    turnEnd(6, 4),
  ]
  assert.equal(countLaterTurns(window, 2), 0)
})

test('a window that opens inside the target turn still counts the turns after it', () => {
  // A long conversation pages its history in, so the window can open after the
  // target Turn's `turn/start`. The Host resolves a row's Turn from its own
  // `data.turn` first (`payloadCoordinates`); a rule that only followed
  // boundaries would call the target unresolvable and drop the count.
  const events: SurfaceEventLike[] = [
    human(300, 7),
    answer(301, 7),
    turnStart(302, 8),
    human(303, 8),
    turnEnd(304, 8),
  ]
  assert.equal(countLaterTurns(events, 301), 1)
})

test('an unknown target cannot say how many turns would be dropped', () => {
  // `undefined`, not 0: a window that never held the message must not tell the
  // user that dropping it costs nothing.
  const window = [
    turnStart(1, 3),
    human(2, 3),
    turnEnd(3, 3),
  ]
  assert.equal(countLaterTurns(window, 99), undefined)
})

test('many rewinds are queried without rescanning the raw marker list', t => {
  const markers = Array.from({ length: 1024 }, (_, index) => rewrite(10_000 + index, index * 4, index * 4 + 1))
  // Reverse order is intentional: marker order is not range order, and the
  // externally visible marker list must remain in its original order.
  const intervals = deriveIntervals(markers.reverse())
  assert.equal(intervals[0]?.from, 4092)
  let reads = 0
  for (const interval of intervals) {
    const from = interval.from
    Object.defineProperty(interval, 'from', { get() { reads += 1; return from } })
  }
  for (let index = 0; index < 200; index += 1) {
    const seq = (index * 7919) % 4096
    assert.equal(covers(intervals, seq), seq % 4 <= 1, `inclusive coverage at ${seq}`)
  }
  t.diagnostic(`1024 markers / 200 out-of-order queries: raw interval reads=${reads}`)
  assert.ok(reads <= 2400, 'queries should use the derived lookup, not scan every raw marker')
})

test('caller-owned interval arrays stay live when the caller changes them', () => {
  const intervals = [{ from: 10, to: 20 }, { from: 40, to: 50 }]
  assert.equal(covers(intervals, 30), false)
  intervals.push({ from: 29, to: 31 })
  assert.equal(covers(intervals, 30), true)
  intervals[2] = { from: 60, to: 70 }
  assert.equal(covers(intervals, 30), false)
})
