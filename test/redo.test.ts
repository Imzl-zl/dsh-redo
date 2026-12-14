/**
 * Regression net for the host half.
 *
 * A retraction is **immediate and permanent**: clicking it writes the surface
 * replacement right away, so a reload cannot bring the retracted conversation
 * back. The host half gets there without writing a turn of its own, which is the
 * constraint everything here is shaped by:
 *
 * - the plugin may not append `turn/start` (its number would not advance the
 *   loop's private counter, and the next history load would refuse the whole
 *   session);
 * - so `/redo <seq>` queues one sentinel through `agent.followup` and waits for
 *   the loop's own turn;
 * - `agent/pre-step` enters that turn with the sentinel alone;
 * - `agent/request` runs with the step open, the sentinel not yet appended and
 *   no request header written — it appends the replacement and cancels the turn
 *   with `dsh-redo/retract`, which makes `prepareRequest` throw one line later.
 *
 * The resulting log is: `turn/start`, `step/start`, one empty `system/message`
 * that replaces the tail, `step/end`, `turn/end(aborted)`. The last tests hand
 * exactly that to the release V4 validator, which is the code a GUI history load
 * runs.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

import { apply } from '../src/index.ts'
import { RETRACT_HOOK } from '../src/protocol.ts'
import {
  createFakeContext, createLoop, runRedo, StubSession,
  type LoopOptions, type StubEvent,
} from './support/fake-loop.ts'

const HEADER = { id: 'session-redo-test', version: 4, createdAt: 1, cwd: 'D:\\test' }

/** What the release reader interprets; a type it does not know is ignored. */
const KNOWN_TYPES = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end',
  'system/message', 'user/message', 'assistant/message',
  'agent/inbox/spliced',
])

/** Seq of the human message a retraction starts from. */
const FIRST_USER = 3

/**
 * A stored V4 log the release reader accepts: one answered turn.
 * @returns the events, rebuilt into a surface by {@link StubSession}.
 */
function storedLog(): StubEvent[] {
  const events: StubEvent[] = []
  const push = (type: string, data: unknown, extra: Omit<Partial<StubEvent>, 'seq'> = {}): void => {
    events.push({ seq: events.length, time: 1, type, data, ...extra })
  }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', {
    turn: 1,
    step: 1,
    message: { id: 'head', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'system' }] },
  }, { surfaceOp: 'append' })
  push('user/message', {
    turn: 1,
    step: 1,
    role: 'user',
    content: [{ type: 'text', text: 'first' }],
    source: { kind: 'user', rpcId: '11111111-1111-4111-8111-111111111111' },
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'answer' }] },
  }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return events
}

/** Install the plugin on a fake context and one loop over a fresh session. */
function harness(stored: readonly StubEvent[] = storedLog(), options: LoopOptions = {}) {
  const { context, dispatch, commands } = createFakeContext()
  // The plugin registers hooks, effects, and one command; the absent services
  // (`fs`, `dshHomePath`) are exactly the composition a plain retraction needs.
  apply(context as unknown as Context)
  const session = new StubSession('session-redo-test', stored)
  const loop = createLoop(session, dispatch, { lastTurn: 1, ...options })
  return { context, dispatch, commands, session, loop }
}

/** What one action appended, without the durable inbox bookkeeping. */
function newEvents(session: StubSession, from: number): StubEvent[] {
  return session.events.slice(from).filter(event => event.type !== 'agent/inbox/spliced')
}

/** Wait until `predicate` holds, so a test can observe a boundary instead of a tick count. */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('the condition never held')
}

/** A composer message, as the Host hands it to the loop. */
function humanPrompt(id: string): UserMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: 'hello again' }],
    source: { kind: 'user', rpcId: `${id}-rpc` },
  } as unknown as UserMessage
}

// ---------------------------------------------------------------------------
// The retraction itself
// ---------------------------------------------------------------------------

test('the command retracts immediately, inside a turn the loop opened', async () => {
  const { commands, session, loop } = harness()
  const from = session.events.length

  const result = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(result.kind, 'success')
  const events = newEvents(session, from)
  assert.deepEqual(events.map(event => event.type), [
    'turn/start', 'step/start', 'system/message', 'step/end', 'turn/end',
  ])
  const replacement = events[2] as StubEvent
  // The loop's own counter advanced, so this turn number is the one a cold read
  // expects next.
  assert.deepEqual((events[0] as StubEvent).data, { turn: 2 })
  const data = replacement.data as { turn: number, step: number, message: Record<string, unknown> }
  assert.equal(data.turn, 2)
  assert.equal(data.step, 1)
  assert.equal(data.message.role, 'system')
  assert.deepEqual(data.message.content, [])
  assert.deepEqual(data.message.source, { kind: 'system-prompt' })
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 4 })
  assert.deepEqual([...(replacement.sourceEventSeqs ?? [])], [3, 4])
  // The command reports the replacement's own seq, so a caller can point at the
  // authoritative event instead of the command record.
  assert.equal(result.sourceEventSeq, replacement.seq)
  assert.deepEqual([...session.surface.nodes], [2, replacement.seq])
  // And the caller only sees the success once the turn is closed.
  assert.equal(loop.agent.status, 'idle')
})

test('the retraction closes as an aborted turn with the retraction cause', async () => {
  const { commands, session, loop } = harness()
  const from = session.events.length

  await runRedo(commands, loop.agent, String(FIRST_USER))

  const closing = newEvents(session, from).at(-1) as StubEvent
  assert.deepEqual(closing.data, {
    turn: 2,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } },
  })
})

test('no model request is made and no sentinel reaches the log', async () => {
  const { commands, session, loop } = harness()
  const from = session.events.length

  await runRedo(commands, loop.agent, String(FIRST_USER))

  const types = session.events.slice(from).map(event => event.type)
  assert.equal(types.includes('request/header'), false, 'a cancelled turn writes no request header')
  assert.equal(types.includes('user/message'), false, 'the sentinel must never be appended')
  assert.equal(types.includes('assistant/message'), false)
  for (const event of session.events) {
    assert.notEqual(
      (event.data as { source?: { kind?: string } }).source?.kind,
      'redo-retract',
      'the sentinel source kind must not survive into the log',
    )
  }
})

test('the inbox is drained of the sentinel and nothing else', async () => {
  const { commands, loop } = harness()

  await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.deepEqual(loop.agent.inbox.nextTurn, [])
  assert.deepEqual(loop.agent.inbox.nextStep, [])
})

test('a failed turn reports back instead of hanging the command', async () => {
  // No model route: `preStep` throws between `turn/start` and the listener, so
  // the hook that would have settled the retraction never runs.
  const { commands, session, loop } = harness(storedLog(), { noModel: true })
  const from = session.events.length

  const result = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /nothing was retracted/)
  const events = newEvents(session, from)
  assert.equal(events.some(event => event.type === 'step/start'), false)
  assert.equal(events.some(event => event.type === 'system/message'), false)
  const closing = events.at(-1) as StubEvent
  assert.equal((closing.data as { reason: { kind: string } }).reason.kind, 'error')
})

// The shipped loop settles a claim at `step/start`, not at `turn/end`, and
// returns an unsettled claim to the `next-turn` head before the turn closes
// (`Inbox.returnClaims`, new in 0.3.0-rc.1). A retraction whose turn failed
// before its step opened therefore came back as a queued message: the command
// only dropped its own registration, and the next turn consumed the sentinel as
// if the user had typed it.
test('a retraction that failed before its step leaves no sentinel queued', async () => {
  for (const options of [{ noModel: true }, { failBeforePreStep: true }] as const) {
    const { commands, loop } = harness(storedLog(), options)

    const result = await runRedo(commands, loop.agent, String(FIRST_USER))

    assert.equal(result.kind, 'error')
    assert.deepEqual(
      loop.agent.inbox.nextTurn.map(message => (message.source as { kind?: string }).kind),
      [],
      `${JSON.stringify(options)}: the retraction's own wake must not survive it`,
    )
  }
})

test('a prompt sent after a failed retraction consumes only the human message', async () => {
  const { commands, session, loop } = harness(storedLog(), { noModel: true })
  await runRedo(commands, loop.agent, String(FIRST_USER))
  // A route is resolvable again: this is the ordinary send the exit criterion
  // names, and it must spend the user's message rather than the wake that the
  // failed retraction left behind.
  loop.setModelAvailable(true)
  const from = session.events.length

  loop.agent.send(humanPrompt('after-failure'), 'next-turn', true)
  await loop.agent.whenIdle()

  const types = newEvents(session, from).map(event => event.type)
  assert.deepEqual(types, [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ])
  const sent = newEvents(session, from).filter(event => event.type === 'user/message') as StubEvent[]
  assert.equal(sent.length, 1, 'the sentinel must not be admitted as a second message')
  assert.equal((sent[0]?.data as { source?: { kind?: string } }).source?.kind, 'user')
})

test('a second retraction is refused while one is running', async () => {
  // Manual mode: the first retraction is registered but its turn has not run, so
  // the second call arrives exactly where a real overlapping click would.
  const { commands, loop } = harness(storedLog(), { manual: true })
  const first = runRedo(commands, loop.agent, String(FIRST_USER))
  const second = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(second.kind, 'error')
  assert.match(second.text ?? '', /already running/)

  await loop.runTurn()
  const settled = await first
  assert.equal(settled.kind, 'success', settled.text)
})

test('a retraction that failed leaves the rest of the queue alone', async () => {
  // The command refuses to retract in front of a queued prompt, so this exercises
  // the cleanup the other way round: whatever the user queued *after* the failure
  // must still be there, and nothing else may be.
  const { commands, loop } = harness(storedLog(), { noModel: true })
  await runRedo(commands, loop.agent, String(FIRST_USER))

  loop.agent.inbox.nextTurn.push(humanPrompt('queued-later'))

  await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.deepEqual(loop.agent.inbox.nextTurn.map(message => message.id), ['queued-later'])
})

test('a prompt-assembly failure also reports back instead of hanging', async () => {
  const { commands, session, loop } = harness(storedLog(), { failBeforePreStep: true })
  const from = session.events.length

  const result = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(result.kind, 'error')
  assert.equal(newEvents(session, from).some(event => event.type === 'system/message'), false)
})

test('a session disposed before the retraction turn settles the command and drops the wake', async () => {
  // The command can outlive its agent: the driver may be torn down between the
  // queued sentinel and the step that would consume it. Every path has to settle
  // the result, and the orphaned wake must not become model-visible input.
  const { dispatch, commands, session, loop } = harness(storedLog(), { manual: true })
  const pending = runRedo(commands, loop.agent, String(FIRST_USER))
  await waitFor(() => loop.agent.inbox.nextTurn.length === 1)

  for (const handler of dispatch.handlers.get('agent/disposed') ?? []) {
    await handler({ agent: loop.agent }, async () => {})
  }
  // The manual driver releases `whenIdle()` on its next turn; disposal already
  // settled the result, so this only retires the wake it left behind.
  await loop.runTurn()
  const result = await pending

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /session closed/)
  assert.deepEqual(loop.agent.inbox.nextTurn, [])
  assert.equal(
    session.events.some(event => (event.data as { source?: { kind?: string } }).source?.kind === 'redo-retract'),
    false,
    'the sentinel must never be appended, not even after disposal',
  )
})

// ---------------------------------------------------------------------------
// Refusals write nothing at all
// ---------------------------------------------------------------------------

test('a target that is not rewritable is refused before any turn starts', async () => {
  const stored = storedLog()
  // Turn the human message into a system node so `not-user` is reachable.
  ;(stored[FIRST_USER] as StubEvent).type = 'system/message'
  const { commands, session, loop } = harness(stored)
  const from = session.events.length

  for (const raw of ['99', '0x10', '1e3', 'abc', '']) {
    const result = await runRedo(commands, loop.agent, raw)
    assert.equal(result.kind, 'error', `${raw} must be refused`)
  }
  assert.equal((await runRedo(commands, loop.agent, '0')).kind, 'error')
  const notUser = await runRedo(commands, loop.agent, String(FIRST_USER))
  assert.match(notUser.text ?? '', /only a message you sent/)
  assert.deepEqual(session.events.slice(from), [], 'a refusal must not open a turn')
  assert.equal(loop.agent.status, 'idle')
})

test('a target that already left the context is refused', async () => {
  const { commands, session, loop } = harness()

  await runRedo(commands, loop.agent, String(FIRST_USER))
  const from = session.events.length
  const again = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(again.kind, 'error')
  assert.match(again.text ?? '', /no longer part of the conversation/)
  assert.deepEqual(session.events.slice(from), [])
})

test('a queued prompt blocks the retraction', async () => {
  // The loop claims one `next-turn` message per turn: retracting in front of a
  // queued prompt would either swallow that prompt or retract a later turn.
  const { commands, session, loop } = harness()
  loop.agent.inbox.nextTurn.push(humanPrompt('queued'))
  const from = session.events.length

  const result = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /already queued/)
  assert.deepEqual(session.events.slice(from), [])
})

test('a session that is still answering blocks the retraction', async () => {
  const { commands, session, loop } = harness()
  loop.agent.status = 'running'
  const from = session.events.length

  const result = await runRedo(commands, loop.agent, String(FIRST_USER))

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /still answering/)
  assert.deepEqual(session.events.slice(from), [])
})

// ---------------------------------------------------------------------------
// Races with the user's own messages
// ---------------------------------------------------------------------------

test('a message that races the sentinel into the same batch is never swallowed', async () => {
  // Manual mode: the command enqueues the sentinel but the driver has not run,
  // so a second wake can land in the same claimed batch.
  const { commands, session, loop } = harness(storedLog(), { manual: true })
  const from = session.events.length
  const settled = runRedo(commands, loop.agent, String(FIRST_USER))
  // `next-step` is claimed before the queued turn's message, so this message
  // sits in front of the sentinel in exactly one batch.
  loop.agent.inbox.nextStep.push(humanPrompt('rival'))

  await loop.runTurn()
  const result = await settled

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /nothing was retracted/)
  const types = newEvents(session, from).map(event => event.type)
  assert.equal(types.includes('system/message'), false, 'no replacement may be written')
  assert.equal(types.includes('user/message'), true, "the user's own message must still be sent")
  assert.equal(types.includes('assistant/message'), true)
})

test('a rival batch continues the pre-step chain instead of letting the plugin author the turn', async () => {
  // Returning an `enter` decision here would make this plugin the author of a
  // user's turn: the loop's default decision (which appends assembled
  // runtime-context) would be skipped, and every listener registered after this
  // plugin would never run. The batch is edited in place and the chain continues.
  const { context, commands, session, loop } = harness(storedLog(), { manual: true })
  const from = session.events.length
  const downstream: (readonly string[])[] = []
  context.on('agent/pre-step', async (payload, next) => {
    const batch = (payload as { messages: readonly UserMessage[] }).messages
    downstream.push(batch.map(message => (message.source as { kind?: string }).kind ?? 'none'))
    return next()
  })
  const settled = runRedo(commands, loop.agent, String(FIRST_USER))
  loop.agent.inbox.nextStep.push(humanPrompt('rival'))

  await loop.runTurn()
  const result = await settled

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /nothing was retracted/)
  assert.deepEqual(downstream, [['user']], 'the chain must continue, with the internal wake already gone')
  const users = newEvents(session, from).filter(event => event.type === 'user/message')
  assert.deepEqual(
    users.map(event => (event.data as { source?: { kind?: string } }).source?.kind),
    ['user'],
    'the user message still runs and no internal wake is admitted',
  )
})

test('a residual internal wake in a user batch also continues the chain', async () => {
  // No retraction is running: the wake is residue from an earlier failure. The
  // batch still belongs to the user, so the plugin must drop only the wake and
  // hand the batch back to the chain.
  const { context, commands, session, loop } = harness(storedLog(), { manual: true })
  const from = session.events.length
  const downstream: (readonly string[])[] = []
  context.on('agent/pre-step', async (payload, next) => {
    const batch = (payload as { messages: readonly UserMessage[] }).messages
    downstream.push(batch.map(message => (message.source as { kind?: string }).kind ?? 'none'))
    return next()
  })
  loop.agent.inbox.nextStep.push(humanPrompt('rival'))
  loop.agent.inbox.nextStep.push({
    id: 'residual-wake',
    role: 'user',
    content: [],
    source: { kind: 'redo-retract' },
  } as unknown as UserMessage)

  await loop.runTurn()

  assert.deepEqual(downstream, [['user']], 'the chain continues with only the human message')
  const users = newEvents(session, from).filter(event => event.type === 'user/message')
  assert.deepEqual(
    users.map(event => (event.data as { source?: { kind?: string } }).source?.kind),
    ['user'],
  )
})

test('a leftover internal wake in the rival batch is dropped, not admitted', async () => {
  // `Inbox.claim` takes all `next-step` messages plus one `next-turn` message.
  // A wake left over from an earlier failed retraction can therefore sit in the
  // same batch as the user's own steering. Only the user's messages may enter.
  const { commands, session, loop } = harness(storedLog(), { manual: true })
  const from = session.events.length
  const pending = runRedo(commands, loop.agent, String(FIRST_USER))
  await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
  loop.agent.inbox.nextStep.push(humanPrompt('rival'))
  loop.agent.inbox.nextStep.push({
    id: 'residual-wake',
    role: 'user',
    content: [],
    source: { kind: 'redo-retract' },
  } as unknown as UserMessage)

  await loop.runTurn()
  const result = await pending

  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /nothing was retracted/)
  const users = newEvents(session, from).filter(event => event.type === 'user/message')
  assert.deepEqual(
    users.map(event => (event.data as { source?: { kind?: string } }).source?.kind),
    ['user'],
    'only the human message may be admitted',
  )
  assert.equal(
    session.events.some(event => (event.data as { source?: { kind?: string } }).source?.kind === 'redo-retract'),
    false,
    'the leftover wake must never reach the log',
  )
})

// ---------------------------------------------------------------------------
// Nothing is armed any more
// ---------------------------------------------------------------------------

test('an ordinary send after a retraction is an ordinary turn', async () => {
  const { commands, session, loop } = harness()
  await runRedo(commands, loop.agent, String(FIRST_USER))
  const from = session.events.length

  loop.agent.send(humanPrompt('next'), 'next-turn', true)
  await loop.agent.whenIdle()

  const added = newEvents(session, from)
  assert.deepEqual(added.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ])
})

// ---------------------------------------------------------------------------
// The host's own reader over what the plugin wrote
// ---------------------------------------------------------------------------

/**
 * Run the release reader over the whole log, failing with its own message.
 * @param session - the session the plugin wrote into.
 */
function assertColdRead(session: StubSession): void {
  assert.doesNotThrow(
    () => {
      assertReleasedV4Relationships(
        { header: HEADER, events: session.events, inheritedEventCount: 0 } as never,
        KNOWN_TYPES,
      )
    },
    'the host refused the log the plugin wrote',
  )
}

test('a retraction leaves a log the release validator accepts', async () => {
  const { commands, session, loop } = harness()
  await runRedo(commands, loop.agent, String(FIRST_USER))

  assertColdRead(session)
})

test('a retraction after a completed send is also accepted', async () => {
  // Two retractions in a row exercise the surface bookkeeping: the second one
  // shadows the first replacement's turn, which is the case the reader is
  // strictest about (`sourceEventSeqs` must name the current surface span).
  const { commands, session, loop } = harness()
  assert.equal((await runRedo(commands, loop.agent, String(FIRST_USER))).kind, 'success')

  loop.agent.send(humanPrompt('follow-up'), 'next-turn', true)
  await loop.agent.whenIdle()
  const sent = session.events.filter(event => event.type === 'user/message').at(-1) as StubEvent
  const second = await runRedo(commands, loop.agent, String(sent.seq))
  assert.equal(second.kind, 'success', second.text)

  assertColdRead(session)
})


