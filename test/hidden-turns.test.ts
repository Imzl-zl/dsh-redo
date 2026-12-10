/**
 * Regression net for "which Turns leave the screen".
 *
 * The reported failure: a session was rewound from its first message, the model
 * context lost every later Turn, and the transcript kept showing them. Hiding
 * started from this plugin's own `user` cell, so a Turn only ever left the
 * screen when one of its messages rendered through that cell — and upstream
 * builds a `user` node only for a `user/message` whose `source.kind` is `user`.
 * A goal round (`source.kind === 'goal'`) renders no cell of this plugin's, so a
 * rewind from the first message left every later goal round on screen while the
 * model had already forgotten it.
 *
 * The rule these tests pin: **every Turn the rewind reached into leaves the
 * screen**, read from the rewind's own range in the log rather than from what
 * happened to render. The Turn that carries the replacement and the new message
 * keeps the replacement outside every interval, so it stays.
 *
 * One shape leaves with no range at all: a retraction Turn the host cancelled
 * under `RETRACT_HOOK` because it could not land. It wrote nothing, so its
 * durable cancel cause is the only thing that can take its empty process row off
 * the screen — and a Turn the *human* stopped must not be mistaken for it.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveHiddenTurns, deriveIntervals, type SurfaceEventLike } from '../src/client/intervals.ts'
import { RETRACT_HOOK } from '../src/protocol.ts'

/** An event builder that numbers its events the way the log does. */
function log() {
  let seq = 0
  const events: SurfaceEventLike[] = []
  const push = (type: string, surfaceOp?: unknown, data?: unknown): SurfaceEventLike => {
    const event: SurfaceEventLike = {
      seq: seq++,
      type,
      ...surfaceOp === undefined ? {} : { surfaceOp },
      ...data === undefined ? {} : { data },
    }
    events.push(event)
    return event
  }
  return {
    events,
    turnStart: (turn: number) => push('turn/start', undefined, { turn }),
    turnEnd: (turn: number) => push('turn/end', undefined, { turn }),
    /** A Turn the retraction hook cancelled: the retraction that could not land. */
    turnEndRetracted: (turn: number) => push('turn/end', undefined, {
      turn, reason: { kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } },
    }),
    /** A Turn the human stopped: it stays on screen. */
    turnEndStopped: (turn: number) => push('turn/end', undefined, {
      turn, reason: { kind: 'aborted', reason: { kind: 'user' } },
    }),
    /** The session's system prompt: a `system/message` upstream renders as a prompt card. */
    systemPrompt: () => push('system/message', 'append', {
      turn: 1,
      step: 1,
      message: { id: 'prompt', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'you are helpful' }] },
    }),
    /** A message the composer sent: the only source upstream renders as a `user` node. */
    human: () => push('user/message', 'append', {
      id: `human-${seq}`,
      role: 'user',
      source: { kind: 'user', rpcId: `rpc-${seq}` },
      content: [{ type: 'text', text: 'hello' }],
    }),
    /** A goal round: a `user/message` upstream renders as a context row, never as a `user` node. */
    goal: () => push('user/message', 'append', {
      id: `goal-${seq}`,
      role: 'user',
      source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: seq },
      content: [{ type: 'text', text: '<goal_round>' }],
    }),
    /** A notice claimed before any human message of its Turn. */
    settled: () => push('user/message', 'append', {
      id: `settled-${seq}`,
      role: 'user',
      source: { kind: 'subagent-settled', subagentId: `child-${seq}` },
      content: [{ type: 'text', text: 'a background subagent finished' }],
    }),
    answer: () => push('assistant/message', 'append', {
      message: { id: `answer-${seq}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    }),
    toolResult: () => push('tool/result', 'append', { callId: `call-${seq}` }),
    /** The replacement this plugin writes: an empty system node citing an earlier span. */
    rewrite: (startSeq: number, endSeq: number) => push('system/message', { op: 'replace', startSeq, endSeq }, {
      turn: 1,
      step: 1,
      message: { id: 'replacement', role: 'system', source: { kind: 'system-prompt' }, content: [] },
    }),
    /** A harness compaction checkpoint: a user node with a summary, citing an earlier span. */
    checkpoint: (startSeq: number, endSeq: number) => push('user/message', { op: 'replace', startSeq, endSeq }, {
      id: 'checkpoint',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c' },
      content: [{ type: 'text', text: 'summary' }],
    }),
    /** A slash-command card: a log-only event outside every Turn. */
    commandCard: (args: string) => push('command/run', undefined, { commandId: `cmd-${seq}`, name: 'redo', args }),
  }
}

/** The reported session: a human Turn, goal Turns, a human Turn, then the rewind. */
function reportedSession() {
  const l = log()
  l.turnStart(1)
  l.systemPrompt()
  const first = l.human().seq
  l.answer()
  l.toolResult()
  l.turnEnd(1)
  l.turnStart(2)
  l.goal()
  l.answer()
  l.turnEnd(2)
  l.turnStart(3)
  l.goal()
  l.answer()
  l.turnEnd(3)
  l.turnStart(4)
  l.human()
  const last = l.answer().seq
  l.turnEnd(4)
  l.turnStart(5)
  l.rewrite(first, last)
  l.human()
  l.turnEnd(5)
  return l
}

test('every turn the rewind reached leaves the screen, goal rounds included', () => {
  assert.deepEqual(deriveHiddenTurns(reportedSession().events), [1, 2, 3, 4])
})

test('a goal round leaves the screen although it renders no message of this plugin', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  l.answer()
  l.turnEnd(1)
  l.turnStart(2)
  const goal = l.goal().seq
  const last = l.answer().seq
  l.turnEnd(2)
  l.turnStart(3)
  l.rewrite(first, last)
  l.human()
  l.turnEnd(3)

  const hidden = deriveHiddenTurns(l.events)
  assert.equal(hidden.includes(2), true, 'the goal round has no user cell to hide it from')
  assert.equal(goal < first || goal > first, true, 'sanity: the goal message is a real event')
})

test('a turn whose only surviving event is its system prompt card still leaves', () => {
  // The reported session's shape: the prompt card sits before the rewind's
  // start, so the Turn's messages are covered while its prompt is not. A prompt
  // belongs to a request, not to this conversation.
  const l = log()
  l.turnStart(1)
  l.systemPrompt()
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  l.human()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [1])
})

test('the turn that carries the replacement and the new message stays', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  l.human()
  l.answer()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [1])
})

test('a harness replacement hides no turn', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.checkpoint(first, last)
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [])
})

test('a turn the rewind reached leaves with the message it lost', () => {
  // A notice was claimed before the target in the same Turn, so part of that
  // Turn outlives the rewind. The Turn still leaves: everything from the
  // message the human chose onward is gone from the context, and a half-empty
  // Turn would read as an answer to a message that is no longer there.
  const l = log()
  l.turnStart(1)
  l.settled()
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  l.human()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [1])
})

test('a turn the retraction hook aborted leaves the screen', () => {
  // A retraction is one host-owned Turn. When its file restore is refused it
  // closes aborted *before* writing the replacement, so the Turn has no surface
  // node at all — neither the interval rule nor the retraction-only rule can see
  // it, and its process row would sit there above nothing. The durable cancel
  // cause is the only trace, which is also why a user stop must not match it.
  const l = log()
  l.turnStart(1)
  l.human()
  l.answer()
  l.turnEndStopped(1)
  l.turnStart(2)
  l.turnEndRetracted(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [2])
})

test('a failed retraction hides its turn even beside a retraction that landed', () => {
  // Turn 2 carries a replacement and the new message, so it stays. Turn 3 is the
  // second retraction, refused: no replacement, nothing to cover. It must leave
  // the screen on its own, without borrowing the earlier interval.
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  l.human()
  l.turnEnd(2)
  l.turnStart(3)
  l.turnEndRetracted(3)

  assert.deepEqual(deriveHiddenTurns(l.events), [1, 3])
})

test('an ordinary turn the human stopped stays on screen', () => {
  // Same shape as a failed retraction, minus the hook cause: a stop is not a
  // retraction, and hiding it would erase the answer the user stopped watching.
  const l = log()
  l.turnStart(1)
  l.human()
  l.answer()
  l.turnEndStopped(1)
  l.turnStart(2)
  l.human()
  l.answer()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [])
})

test('a turn that holds only a replacement leaves the screen', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [1, 2])
})

test('a rewound command card outside every turn hides no turn', () => {
  const l = log()
  l.turnStart(1)
  l.human()
  l.answer()
  l.turnEnd(1)
  const card = l.commandCard('1')
  l.turnStart(2)
  l.rewrite(card.seq, card.seq)
  l.human()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [])
})

test('a turn still open at the end of the window is read the same way', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const last = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, last)
  // No turn/end for turn 2: the window ends while it is still open.

  assert.deepEqual(deriveHiddenTurns(l.events), [1, 2])
})

test('an ordinary window hides nothing', () => {
  const l = log()
  l.turnStart(1)
  l.systemPrompt()
  l.human()
  l.answer()
  l.turnEnd(1)
  l.turnStart(2)
  l.goal()
  l.answer()
  l.turnEnd(2)

  assert.deepEqual(deriveHiddenTurns(l.events), [])
})

test('two rewinds report each turn once, ascending', () => {
  const l = log()
  l.turnStart(1)
  const first = l.human().seq
  const firstLast = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(first, firstLast)
  l.human()
  const secondFirst = l.answer().seq
  l.turnEnd(2)
  l.turnStart(3)
  const secondLast = l.answer().seq
  l.turnEnd(3)
  l.turnStart(4)
  l.rewrite(secondFirst, secondLast)
  l.human()
  l.turnEnd(4)

  const hidden = deriveHiddenTurns(l.events)
  assert.deepEqual(hidden, [1, 2, 3])
  assert.equal(new Set(hidden).size, hidden.length)
})

test('a window that opens inside a turn reads that turn the way the host renders it', () => {
  // A long conversation pages its history in, so the window can open after a
  // turn's `turn/start`. The host resolves a row's Turn from the event's own
  // `data.turn` first (`payloadCoordinates`), so a rule that only followed
  // boundaries would call these rows turn-less and leave them on screen.
  const events: SurfaceEventLike[] = [
    { seq: 300, type: 'user/message', surfaceOp: 'append', data: { turn: null, source: { kind: 'goal', round: 4 }, content: [] } },
    { seq: 301, type: 'assistant/message', surfaceOp: 'append', data: { turn: 7, step: 2, message: { content: [] } } },
    { seq: 302, type: 'user/message', surfaceOp: 'append', data: { turn: 8, source: { kind: 'user', rpcId: 'r' }, content: [] } },
    { seq: 303, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 301, endSeq: 301 }, data: { turn: 9, step: 1, message: { content: [] } } },
    { seq: 304, type: 'turn/start', data: { turn: 9 } },
    { seq: 305, type: 'user/message', surfaceOp: 'append', data: { turn: 9, source: { kind: 'user', rpcId: 'r2' }, content: [] } },
  ]

  // Turn 7's answer was rewound even though its `turn/start` is outside the window.
  assert.deepEqual(deriveHiddenTurns(events), [7])
})

test('a shared interval table saves a second full scan of the same window', () => {
  const l = log()
  l.turnStart(1)
  const start = l.human().seq
  const end = l.answer().seq
  l.turnEnd(1)
  l.turnStart(2)
  l.rewrite(start, end)
  l.turnEndRetracted(2)
  let reads = 0
  const events = l.events.map(event => new Proxy(event, {
    get(target, key) { if (key === 'type') reads += 1; return Reflect.get(target, key) },
  }))
  const intervals = deriveIntervals(events)
  reads = 0
  assert.deepEqual(deriveHiddenTurns(events), [1, 2])
  const full = reads
  reads = 0
  assert.deepEqual(deriveHiddenTurns(events, intervals), [1, 2])
  assert.equal(full - reads, events.length, 'the already derived markers must not be collected again')
})
