/**
 * The host half wired into the **real** loop.
 *
 * Every other host test drives `test/support/fake-loop.ts`, which reproduces the
 * loop's side of the contract as it was read from `agent-loop`. That stub is the
 * right vehicle for races a real driver will not stage on demand, but it cannot
 * by itself show that this plugin still fits the host it ships against: it is
 * the plugin's own reading of the loop, and a misreading would agree with
 * itself.
 *
 * So this file mounts the production pieces — `SessionStore`, the persisted
 * Session data service, the projection registry, the system-prompt registry, the
 * tool runtime, `AgentRegistry`, the production `ReactLoopAgent`, the real
 * `commands` registry — and drives `/redo` through them. Only the model is a
 * double, which is the one boundary a test may replace: it is the paid,
 * third-party edge.
 *
 * What these tests are for, in order of how much they would have hurt:
 *
 * - a retraction on the real loop writes its replacement inside the turn the
 *   loop opened, advances the loop's counter, and calls the model zero times;
 * - a turn that fails **before** its step opens returns its claim to the inbox
 *   (`Inbox.returnClaims`, new in 0.3.0-rc.1), and this plugin's sentinel must
 *   not be left there to be consumed as if the user had typed it.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createUserMessage, LlmAdapter,
  type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {
  mountAgentLoopTestDependencies, mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'

import { apply } from '../src/index.ts'
import { resolveConfirmPolicy } from '../src/client/confirm-policy.ts'
import { queryIndexEvidence, type ReadPage } from '../src/client/index-evidence.ts'
import { parseRestoreSummary, RETRACT_HOOK } from '../src/protocol.ts'
import { TurnCapture, whenAllRecorded } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'
import { afterOf } from './support/after.ts'
import { coverage, OBSERVED } from './support/coverage.ts'

const HEADER = { id: 'session-real-loop', version: 4, createdAt: 1, cwd: 'D:\\test' }

/** Event types the release reader knows; anything else is ignored by it. */
const KNOWN_TYPES = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end',
  'system/message', 'user/message', 'assistant/message', 'request/header',
  'agent/inbox/spliced', 'command/run', 'command/done',
])

/** The retraction's own source kind, which must never reach the log. */
const SENTINEL_KIND = 'redo-retract'

/**
 * Narrow loaded events to one type, so a field read is the declared shape.
 * @param events - loaded events, oldest first.
 * @param type - the event type to keep.
 * @returns the matching events, narrowed.
 */
function eventsOf<Type extends SessionEvent['type']>(
  events: readonly SessionEvent[],
  type: Type,
): Extract<SessionEvent, { type: Type }>[] {
  return events.filter((event): event is Extract<SessionEvent, { type: Type }> => event.type === type)
}

/**
 * The one event of a type, failing the test when it is absent.
 * @param events - loaded events, oldest first.
 * @param type - the event type to find.
 * @returns the single matching event, narrowed.
 */
function oneEventOf<Type extends SessionEvent['type']>(
  events: readonly SessionEvent[],
  type: Type,
): Extract<SessionEvent, { type: Type }> {
  const found = eventsOf(events, type)
  assert.equal(found.length, 1, `expected exactly one ${type}`)
  return found[0] as Extract<SessionEvent, { type: Type }>
}

/**
 * The model boundary: one scripted reply per call, never a network request.
 *
 * `stream` is where a real adapter would spend money and time, so it is the only
 * thing replaced here. Every call is recorded, which is how the tests prove a
 * retraction makes none.
 */
class ScriptedAdapter extends LlmAdapter {
  /** One entry per model call, in order. */
  readonly calls: GenerateOptions[] = []
  private readonly reply: string

  constructor(reply: string) {
    super()
    this.reply = reply
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const { reply } = this
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: reply.length } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Mount the production host and this plugin on it.
 * @param options - a private home for snapshots, and a hook that registers
 *   listeners **before** the plugin so load-order-sensitive takeovers are real.
 * @returns the context, the production agent, and the adapter.
 */
async function realLoop(options: {
  readonly home?: string
  readonly beforeApply?: (ctx: Context) => void
} = {}) {
  const adapter = new ScriptedAdapter('first answer')
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['mock'], adapter)
  // The real command registry: `/redo` is invoked the way the composer invokes
  // it, so its lifecycle events and its result mapping are the shipped ones.
  await ctx.plugin(CommandRuntime)
  const home = options.home
  if (home !== undefined) ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  // Listeners registered here sit *before* the plugin in the waterfall, which is
  // the order that used to be able to veto the retraction takeover.
  options.beforeApply?.(ctx)
  apply(ctx as never)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>('session-real-loop'), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, agent, adapter }
}

/**
 * Run one real turn so the log holds a human message to retract.
 * @param agent - the production agent.
 * @param text - what the human sends.
 */
async function sendHumanTurn(
  agent: Awaited<ReturnType<typeof realLoop>>['agent'],
  text: string,
): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

/** The first human message's seq. */
function firstUserSeq(agent: Awaited<ReturnType<typeof realLoop>>['agent']): number {
  const event = agent.session.snapshotEvents().find(entry => entry.type === 'user/message')
  assert.ok(event !== undefined, 'the seeded turn must have recorded a user message')
  return event.seq
}

/** Run `/redo` the way the composer does, and return the handler's result. */
async function runCommand(
  ctx: Context,
  agent: Awaited<ReturnType<typeof realLoop>>['agent'],
  line: string,
): Promise<{ kind: 'success' | 'error', text?: string }> {
  const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
  assert.ok(execution !== undefined, `${line} must resolve a registered command`)
  return execution.result
}

test('the real loop performs a retraction inside a turn it opened, with no model call', async () => {
  const { ctx, agent, adapter } = await realLoop()
  await sendHumanTurn(agent, 'first question')
  assert.equal(adapter.calls.length, 1, 'the setup turn is the one real model call')
  const target = firstUserSeq(agent)
  // The span the retraction must shadow is the surface from the target to the
  // tail at the moment it runs — the replacement is written before the claimed
  // prompt is appended, so nothing after it survives.
  const surfaceBefore = [...agent.session.surface.nodes]
  const expectedSpan = surfaceBefore.slice(surfaceBefore.indexOf(target as never))
  assert.ok(expectedSpan.length > 0, 'the target must still be on the surface')
  const from = agent.session.snapshotEvents().length

  const result = await runCommand(ctx, agent, `/redo ${String(target)}`)

  assert.equal(result.kind, 'success', result.text)
  const appended = agent.session.snapshotEvents().slice(from)
  assert.equal(adapter.calls.length, 1, 'a retraction must not call the model')
  assert.equal(appended.some(event => event.type === 'request/header'), false, 'no request header')
  assert.equal(appended.some(event => event.type === 'user/message'), false, 'the sentinel must not be appended')
  // The turn number is the loop's own, advanced from the log it seeded itself
  // with: a plugin-opened turn would have reused this number and broken the log.
  assert.deepEqual(
    appended.filter(event => event.type === 'turn/start').map(event => event.data),
    [{ turn: 2 }],
  )
  const replacement = oneEventOf(appended, 'system/message')
  assert.equal(replacement.data.turn, 2)
  assert.equal(replacement.data.step, 1)
  assert.equal(replacement.data.message.role, 'system')
  assert.deepEqual(replacement.data.message.content, [])
  assert.deepEqual(
    replacement.surfaceOp,
    { op: 'replace', startSeq: target, endSeq: expectedSpan[expectedSpan.length - 1] },
  )
  assert.deepEqual(
    [...(replacement.sourceEventSeqs ?? [])],
    expectedSpan,
    'the replacement must cover the whole shadowed span',
  )
  const closing = appended.findLast(event => event.type === 'turn/end')
  assert.deepEqual(closing?.data, {
    turn: 2,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } },
  })
  assert.equal(agent.status, 'idle')
})

test('the log a real retraction leaves cold-reads through the release validator', async () => {
  const { ctx, agent } = await realLoop()
  await sendHumanTurn(agent, 'first question')
  await runCommand(ctx, agent, `/redo ${String(firstUserSeq(agent))}`)

  assert.doesNotThrow(() => {
    assertReleasedV4Relationships(
      {
        header: HEADER,
        events: agent.session.snapshotEvents(),
        inheritedEventCount: 0,
      } as never,
      KNOWN_TYPES,
    )
  }, 'the shipped reader refused the log the plugin wrote on the shipped loop')
})

test('a turn that fails before its step leaves no sentinel queued for the next prompt', async () => {
  const { ctx, agent, adapter } = await realLoop()
  await sendHumanTurn(agent, 'first question')
  const target = firstUserSeq(agent)
  // A prompt section that throws makes `assemble()` fail between the claim and
  // the waterfall — the new loop's "failure before the step opened" case, and
  // the one that returns the claim to the inbox.
  const retire = ctx.systemPrompt.section({
    name: 'redo-test-broken-section',
    order: 1000,
    text: () => { throw new Error('prompt assembly failed') },
  })
  const from = agent.session.snapshotEvents().length

  let result: { kind: 'success' | 'error', text?: string }
  try {
    result = await runCommand(ctx, agent, `/redo ${String(target)}`)
  } finally {
    retire()
  }

  assert.equal(result.kind, 'error')
  const appended = agent.session.snapshotEvents().slice(from)
  assert.equal(appended.some(event => event.type === 'step/start'), false, 'the step must never have opened')
  assert.equal(appended.some(event => event.type === 'system/message'), false, 'nothing may be retracted')
  assert.equal(agent.status, 'idle')
  assert.deepEqual(
    agent.inbox.nextTurn.map(message => (message.source as { kind?: string }).kind),
    [],
    'the failed retraction must not leave its own wake queued',
  )

  // With the section retired, the next prompt is the ordinary one it looks like:
  // exactly one user message, and it is the human's.
  await sendHumanTurn(agent, 'second question')
  assert.deepEqual(
    eventsOf(agent.session.snapshotEvents(), 'user/message')
      .map(event => (event.data.source as { kind?: string }).kind),
    ['user', 'user'],
    'the sentinel must not be spent as a user message',
  )
  assert.equal(adapter.calls.length, 2, 'one model call per human turn, and no more')
  assert.equal(
    eventsOf(agent.session.snapshotEvents(), 'user/message')
      .some(event => (event.data.source as { kind?: string }).kind === SENTINEL_KIND),
    false,
    'the sentinel source kind must not survive into the log',
  )
})

// ---------------------------------------------------------------------------
// Taking the request slot back from an earlier listener
// ---------------------------------------------------------------------------

// A listener registered before the plugin owns the request decision slot under
// a registration-order waterfall: returning a config without calling `next()`
// leaves every later listener — including the retraction — unexecuted. That is
// not hypothetical: the shipped `fs-observation-policy` does exactly this on the
// fs intent slots. The retraction therefore registers first (`prepend`) and
// always continues the chain itself.
test('a request listener that returns a config without calling next cannot bypass the retraction', async () => {
  const { ctx, agent, adapter } = await realLoop({
    beforeApply: (context) => {
      context.on('agent/request', () => Promise.resolve({ provider: 'mock', model: 'mock' }))
    },
  })
  await sendHumanTurn(agent, 'first question')
  const target = firstUserSeq(agent)
  const from = agent.session.snapshotEvents().length

  const result = await runCommand(ctx, agent, `/redo ${String(target)}`)

  const appended = agent.session.snapshotEvents().slice(from)
  // All four facts in one comparison: before the takeover fix the command
  // reports an error, the model is asked once more, the sentinel lands as a
  // user message, and no replacement exists.
  assert.deepEqual({
    command: result.kind,
    adapterCalls: adapter.calls.length,
    sentinelUsers: eventsOf(appended, 'user/message').length,
    replacements: eventsOf(appended, 'system/message').length,
  }, { command: 'success', adapterCalls: 1, sentinelUsers: 0, replacements: 1 }, result.text)
  const closing = appended.findLast(event => event.type === 'turn/end')
  assert.deepEqual(closing?.data, {
    turn: 2,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } },
  })
  assert.equal(agent.status, 'idle')
})

test('a request listener that throws still leaves a settled retraction', async () => {
  const agentErrors: unknown[] = []
  const { ctx, agent, adapter } = await realLoop({
    beforeApply: (context) => {
      context.on('agent/error', (payload) => { agentErrors.push(payload) })
      context.on('agent/request', (payload, next) => (
        // The setup turn is ordinary; the failure is staged for the retraction
        // turn, which is the one the takeover has to survive.
        payload.turn === 1 ? next() : Promise.reject(new Error('request config unavailable'))
      ))
    },
  })
  await sendHumanTurn(agent, 'first question')
  const target = firstUserSeq(agent)
  const from = agent.session.snapshotEvents().length

  const result = await runCommand(ctx, agent, `/redo ${String(target)}`)

  const appended = agent.session.snapshotEvents().slice(from)
  assert.deepEqual({
    command: result.kind,
    adapterCalls: adapter.calls.length,
    sentinels: eventsOf(appended, 'user/message').length,
    replacements: eventsOf(appended, 'system/message').length,
  }, { command: 'success', adapterCalls: 1, sentinels: 0, replacements: 1 }, result.text)
  const closing = appended.findLast(event => event.type === 'turn/end')
  assert.deepEqual(closing?.data, {
    turn: 2,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } },
  })
  // The retraction completed and cancelled the turn before the request could be
  // built, so the downstream exception never becomes a visible agent error.
  assert.deepEqual(agentErrors, [], 'the cancelled retraction turn must not raise agent/error')
  assert.equal(agent.status, 'idle')
})

// ---------------------------------------------------------------------------
// Restore-only and the loop's non-turn boundary
// ---------------------------------------------------------------------------

/**
 * Seed one Turn's snapshot the way the fs intents do, for the real agent's
 * session id and Turn 1.
 * @param home - snapshot home.
 * @param sessionId - the real agent's session.
 * @param file - path the Turn will be recorded as changing.
 * @param before - bytes the file held before the Turn.
 * @param after - bytes the Turn leaves behind (its proven post-state).
 */
async function seedTurnSnapshot(
  home: string, sessionId: string, file: string, before: string, after: string,
): Promise<void> {
  await writeFile(file, before)
  const config: StoreConfig = { root: join(home, 'redo', 'snapshots'), maxBytes: 2 * 1024 * 1024 }
  const capture = new TurnCapture(config, sessionId, 1, () => {})
  capture.capture(file)
  await capture.settled()
  await writeFile(file, after)
  capture.recordAfter(file, await afterOf(file))
  await capture.close(OBSERVED)
}

test('a UI abort during request preparation prevents a pending retraction', async () => {
  const controller = new AbortController()
  const { ctx, agent, adapter } = await realLoop({
    beforeApply: (context) => {
      context.on('agent/request', (payload, next) => {
        if (payload.turn === 2) controller.abort()
        return next()
      })
    },
  })
  await sendHumanTurn(agent, 'first question')
  const from = agent.session.snapshotEvents().length
  await assert.rejects(ctx.commands.execute(agent, `/redo ${String(firstUserSeq(agent))}`, [], controller.signal), { name: 'AbortError' })
  await agent.whenIdle()
  const appended = agent.session.snapshotEvents().slice(from)
  assert.equal(eventsOf(appended, 'system/message').length, 0)
  assert.equal(eventsOf(appended, 'user/message').length, 0)
  assert.equal(adapter.calls.length, 1)
})

test('retry-files leaves the disk and surface intact when request preparation fails', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-retry-prepare-'))
  try {
    const { ctx, agent, adapter } = await realLoop({
      home,
      beforeApply: (context) => {
        context.on('agent/request', (payload, next) => (
          payload.turn === 1 ? next() : Promise.reject(new Error('request config unavailable'))
        ))
      },
    })
    await sendHumanTurn(agent, 'first question')
    await whenAllRecorded()
    const file = join(home, 'code.js')
    await seedTurnSnapshot(home, agent.session.id, file, 'before the turn', 'written by the turn')
    const from = agent.session.snapshotEvents().length
    const result = await runCommand(ctx, agent, `/redo ${String(firstUserSeq(agent))} retry-files`)
    const appended = agent.session.snapshotEvents().slice(from)
    assert.equal(result.kind, 'error', result.text)
    assert.equal(eventsOf(appended, 'turn/start').length, 1, 'the request reached the retry turn')
    assert.equal(eventsOf(appended, 'user/message').length, 0)
    assert.equal(eventsOf(appended, 'system/message').length, 0)
    assert.equal(adapter.calls.length, 1)
    assert.equal(await readFile(file, 'utf8'), 'written by the turn')
    assert.equal(agent.status, 'idle')
  } finally {
    await whenAllRecorded()
    await rm(home, { recursive: true, force: true })
  }
})

test('restore-only runs on the maintenance boundary and never beside a running loop', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-restore-'))
  try {
    const { ctx, agent, adapter } = await realLoop({ home })
    await sendHumanTurn(agent, 'first question')
    const target = firstUserSeq(agent)
    const file = join(home, 'code.js')
    await seedTurnSnapshot(home, agent.session.id, file, 'before the turn', 'written by the turn')

    // While another maintenance task owns the agent, a restore-only click must
    // decline: the public non-turn boundary is the only interlock with the loop.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const held = agent.runMaintenance(async () => { await gate })
    try {
      const refused = await runCommand(ctx, agent, `/redo ${String(target)} restore`)
      assert.equal(refused.kind, 'error')
      assert.equal(await readFile(file, 'utf8'), 'written by the turn', 'a refused restore writes no file')
    } finally {
      release()
      await held
    }

    // The restore's own disk pass claims that boundary: it is already owned when
    // the command handler yields, so a concurrent maintenance task is rejected.
    const running = runCommand(ctx, agent, `/redo ${String(target)} restore`)
    assert.throws(
      () => agent.runMaintenance(async () => {}),
      /already has active work/,
      'the restore must run on the agent maintenance boundary, not beside a turn',
    )
    const from = agent.session.snapshotEvents().length
    const restored = await running
    assert.equal(restored.kind, 'success', restored.text)
    assert.equal(await readFile(file, 'utf8'), 'before the turn')
    const appended = agent.session.snapshotEvents().slice(from)
    assert.equal(appended.some(event => event.type === 'turn/start'), false, 'restore-only opens no turn')
    assert.equal(appended.some(event => event.type === 'system/message'), false, 'restore-only writes no replacement')
    assert.equal(adapter.calls.length, 1, 'restore-only spends no model call')
    assert.equal(agent.status, 'idle')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P1/P2: trusted post-write state and the before/after/current rule
// ---------------------------------------------------------------------------

test('real edit tool: a manual change after the turn blocks strict restore and is never overwritten', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-conflict-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-conflict',
      batch: [{
        id: 'call-edit', name: 'edit',
        args: { file_path: file, old_string: 'original bytes', new_string: 'edited bytes' },
      }],
    })
    await sendHumanTurn(agent, 'edit work.txt')
    assert.equal(await readFile(file, 'utf8'), 'edited bytes')
    // The user edits the file after the turn finished.
    await writeFile(file, 'manual edit')
    const target = firstUserSeq(agent)
    const from = agent.session.snapshotEvents().length

    const strict = await runCommand(ctx, agent, `/redo ${String(target)} files`)
    assert.equal(strict.kind, 'error', strict.text)
    assert.match(strict.text ?? '', /changed since the turn/u)
    assert.equal(await readFile(file, 'utf8'), 'manual edit', 'the manual edit is untouched')
    assert.equal(
      agent.session.snapshotEvents().slice(from).some(event => event.type === 'system/message'),
      false,
      'a refused strict retraction writes no replacement',
    )

    const loose = await runCommand(ctx, agent, `/redo ${String(target)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.deepEqual(parseRestoreSummary(loose.text), { restored: 0, removed: 0, skipped: 1 })
    assert.match(loose.text ?? '', /changed since the turn/u)
    assert.equal(await readFile(file, 'utf8'), 'manual edit', 'a loose restore skips the conflict too')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('real edit tool: a file already back at the pre-turn bytes is reported, not rewritten', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-already-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-already',
      batch: [{
        id: 'call-edit', name: 'edit',
        args: { file_path: file, old_string: 'original bytes', new_string: 'edited bytes' },
      }],
    })
    await sendHumanTurn(agent, 'edit work.txt')
    assert.equal(await readFile(file, 'utf8'), 'edited bytes')
    // The user already put the original content back.
    await writeFile(file, 'original bytes')
    const target = firstUserSeq(agent)
    const from = agent.session.snapshotEvents().length

    const result = await runCommand(ctx, agent, `/redo ${String(target)} files`)
    assert.equal(result.kind, 'success', result.text)
    assert.deepEqual(parseRestoreSummary(result.text), { restored: 0, removed: 0, skipped: 0 })
    assert.match(result.text ?? '', /1 already at the pre-turn content/u)
    assert.equal(await readFile(file, 'utf8'), 'original bytes')
    const appended = agent.session.snapshotEvents().slice(from)
    assert.equal(eventsOf(appended, 'system/message').length, 1, 'the conversation was retracted')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('real write tool: a new file the user edited is not deleted, and an untouched one is', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-create-'))
  const home2 = await mkdtemp(join(tmpdir(), 'dsh-redo-real-create-clean-'))
  try {
    const created = join(home, 'created.txt')
    const kept = join(home, 'kept.txt')
    const first = await realToolLoop({
      home,
      sessionId: 'session-real-create-conflict',
      batch: [{
        id: 'call-write', name: 'write',
        args: { file_path: created, content: 'made by the turn' },
      }],
    })
    await sendHumanTurn(first.agent, 'create created.txt')
    assert.equal(await readFile(created, 'utf8'), 'made by the turn')
    await writeFile(created, 'user changed the new file')

    const target = firstUserSeq(first.agent)
    const refused = await runCommand(first.ctx, first.agent, `/redo ${String(target)} files`)
    assert.equal(refused.kind, 'error', refused.text)
    assert.match(refused.text ?? '', /changed since the turn/u)
    assert.equal(await readFile(created, 'utf8'), 'user changed the new file', 'a user-edited new file is not deleted')

    const second = await realToolLoop({
      home: home2,
      sessionId: 'session-real-create-clean',
      batch: [{
        id: 'call-write', name: 'write',
        args: { file_path: kept, content: 'made by the turn' },
      }],
    })
    await sendHumanTurn(second.agent, 'create kept.txt')
    assert.equal(await readFile(kept, 'utf8'), 'made by the turn')
    const clean = await runCommand(second.ctx, second.agent, `/redo ${String(firstUserSeq(second.agent))} files`)
    assert.equal(clean.kind, 'success', clean.text)
    assert.deepEqual(parseRestoreSummary(clean.text), { restored: 0, removed: 1, skipped: 0 })
    await assert.rejects(readFile(kept, 'utf8'), { code: 'ENOENT' })
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(home2, { recursive: true, force: true })
  }
})

test('real apply_patch tool: a deleted file is recreated only when the deletion is still the proven state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-delete-'))
  try {
    const deleted = join(home, 'deleted.txt')
    await writeFile(deleted, 'original bytes')
    const patch = [
      '*** Begin Patch',
      `*** Delete File: ${deleted}`,
      '*** End Patch',
    ].join('\n')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-delete',
      batch: [{ id: 'call-patch', name: 'apply_patch', args: { input: patch } }],
    })
    await sendHumanTurn(agent, 'delete deleted.txt')
    await assert.rejects(readFile(deleted, 'utf8'), { code: 'ENOENT' })

    const target = firstUserSeq(agent)
    const restored = await runCommand(ctx, agent, `/redo ${String(target)} files`)
    assert.equal(restored.kind, 'success', restored.text)
    assert.deepEqual(parseRestoreSummary(restored.text), { restored: 1, removed: 0, skipped: 0 })
    assert.equal(await readFile(deleted, 'utf8'), 'original bytes', 'the captured bytes come back')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('real apply_patch tool: a deleted file someone recreated with new content is not overwritten', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-delete-conflict-'))
  try {
    const deleted = join(home, 'deleted.txt')
    await writeFile(deleted, 'original bytes')
    const patch = [
      '*** Begin Patch',
      `*** Delete File: ${deleted}`,
      '*** End Patch',
    ].join('\n')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-delete-conflict',
      batch: [{ id: 'call-patch', name: 'apply_patch', args: { input: patch } }],
    })
    await sendHumanTurn(agent, 'delete deleted.txt')
    await assert.rejects(readFile(deleted, 'utf8'), { code: 'ENOENT' })
    await writeFile(deleted, 'user recreated it')

    const result = await runCommand(ctx, agent, `/redo ${String(firstUserSeq(agent))} files`)
    assert.equal(result.kind, 'error', result.text)
    assert.match(result.text ?? '', /changed since the turn/u)
    assert.equal(await readFile(deleted, 'utf8'), 'user recreated it')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a tool that writes but never reports a post-write version makes strict restore refuse', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-unproven-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-unproven',
      fileTools: false,
      extraTools: (context) => { registerUnprovenEdit(context, 'none') },
      batch: [{
        id: 'call-edit', name: 'edit',
        args: { file_path: file, new_text: 'written without an observation' },
      }],
    })
    await sendHumanTurn(agent, 'edit work.txt')
    assert.equal(await readFile(file, 'utf8'), 'written without an observation')

    const result = await runCommand(ctx, agent, `/redo ${String(firstUserSeq(agent))} files`)
    assert.equal(result.kind, 'error', result.text)
    assert.match(result.text ?? '', /post-turn state was never proven/u)
    assert.equal(await readFile(file, 'utf8'), 'written without an observation')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a stale observation (the version before the write) cannot prove the post-write state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-stale-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')
    const { ctx, agent } = await realToolLoop({
      home,
      sessionId: 'session-real-stale',
      fileTools: false,
      extraTools: (context) => { registerUnprovenEdit(context, 'stale') },
      batch: [{
        id: 'call-edit', name: 'edit',
        args: { file_path: file, new_text: 'written after a stale observation' },
      }],
    })
    await sendHumanTurn(agent, 'edit work.txt')
    assert.equal(await readFile(file, 'utf8'), 'written after a stale observation')

    const result = await runCommand(ctx, agent, `/redo ${String(firstUserSeq(agent))} files`)
    assert.equal(result.kind, 'error', result.text)
    assert.match(result.text ?? '', /post-turn state was never proven/u)
    assert.equal(await readFile(file, 'utf8'), 'written after a stale observation')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R6: regeneration is one Host-owned turn and one model call
// ---------------------------------------------------------------------------

test('a retry rewinds and sends the original content with exactly one model call', async () => {
  const { ctx, agent, adapter } = await realLoop()
  await sendHumanTurn(agent, 'first question')
  assert.equal(adapter.calls.length, 1, 'the setup turn is the one call so far')
  const target = firstUserSeq(agent)
  const from = agent.session.snapshotEvents().length

  const result = await runCommand(ctx, agent, `/redo ${String(target)} retry`)

  assert.equal(result.kind, 'success', result.text)
  const appended = agent.session.snapshotEvents().slice(from)
  // The loop updates its own system prompt with a single-node `system/message`
  // replacement as well, so the replacement this test is about is the one that
  // starts at the message the user picked.
  const replacements = appended.filter(event => (
    event.type === 'system/message'
    && (event as { surfaceOp?: { op?: string, startSeq?: number } }).surfaceOp?.op === 'replace'
    && (event as unknown as { surfaceOp: { startSeq: number } }).surfaceOp.startSeq === target
  ))
  assert.equal(replacements.length, 1, 'one replacement of the picked span, written once')
  const users = eventsOf(appended, 'user/message')
  assert.equal(users.length, 1, 'exactly one new message was admitted')
  // The content is the target's own, read back from the log by the Host — not a
  // copy the client sent, and not the private sentinel.
  assert.deepEqual(
    (users[0]?.data as { content: readonly unknown[] }).content,
    [{ type: 'text', text: 'first question' }],
  )
  assert.equal(adapter.calls.length, 2, 'the regeneration is one real model call, not zero and not two')
  // A retry is a normal completed turn: the loop's request was made, so the turn
  // must not be cancelled the way a retraction's turn is.
  const ends = eventsOf(appended, 'turn/end')
  assert.equal((ends[0]?.data as { reason: { kind: string } }).reason.kind, 'completed')
})

// ---------------------------------------------------------------------------
// U1: real tool pipeline — tools/execute (prepend) + readOnlyTools
// ---------------------------------------------------------------------------

/** Adapter that requests one scripted batch of tool calls on its first turn, then replies with text. */
class ToolStepAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private readonly batch: readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[]

  constructor(batch: readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[]) {
    super()
    this.batch = batch
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    if (this.calls.length === 1) {
      for (const [index, call] of this.batch.entries()) {
        const id = brandString<ToolCallId>(call.id)
        const raw = JSON.stringify(call.args)
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: raw }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: raw } }
      }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = 'done'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: text.length } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Register the two non-file tools the pipeline tests need: a read-only search
 * that emits no fs events, and an opaque shell stand-in. The file tools
 * themselves are the **real** `@deepseek-ai/dsh-tool-fs` plugin, mounted
 * separately so the edit path is the shipped one, not a test double.
 */
function registerPipelineTools(ctx: Context): void {
  const stringOutput = {
    schema: { type: 'string' as const },
    render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
  }
  ctx.tools.register(defineTool({
    name: 'grep',
    description: 'Read-only search (no fs/observed)',
    parameters: { pattern: { type: 'string', required: true, description: 'pattern' } },
    output: stringOutput,
    async execute() { return 'matched' },
  }))
  ctx.tools.register(defineTool({
    name: 'bash',
    description: 'Opaque shell command',
    parameters: { command: { type: 'string', required: true, description: 'command' } },
    output: stringOutput,
    async execute() { return 'ran shell' },
  }))
}

/** One scripted model call: a batch of tool calls on the first turn, text afterwards. */
type ToolBatch = readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[]

/**
 * Mount the production loop with the **real** file tools (`@deepseek-ai/dsh-tool-fs`)
 * and a scripted model, so a file mutation runs the shipped lifecycle:
 * `fs/*-intent` → provider write → `fs/observed` → tool result.
 */
async function realToolLoop(options: {
  readonly home: string
  readonly sessionId: string
  readonly batch: ToolBatch
  readonly fileTools?: boolean
  readonly extraTools?: (ctx: Context) => void
}) {
  const adapter = new ToolStepAdapter(options.batch)
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(CommandRuntime)
  ctx.provide('dshHomePath', (...segments: string[]) => join(options.home, ...segments))
  registerPipelineTools(ctx)
  options.extraTools?.(ctx)
  if (options.fileTools !== false) {
    await ctx.plugin(ToolFs, { read: false, readImage: false, write: true, edit: true, applyPatch: true })
  }
  apply(ctx as never)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>(options.sessionId), {
    provider: 'mock',
    model: 'mock',
  }, { cwd: options.home })
  return { ctx, agent, adapter }
}

/**
 * A file tool that resolves a mutation intent and writes, but never reports a
 * post-write version the way the shipped tools do. `emit: 'stale'` reports the
 * pre-write version instead (what a read observation would carry).
 */
function registerUnprovenEdit(ctx: Context, emit: 'none' | 'stale'): void {
  ctx.tools.register(defineTool({
    name: 'edit',
    description: 'Writes through ctx.fs without a trustworthy post-write observation',
    parameters: {
      file_path: { type: 'string', required: true, description: 'file path' },
      new_text: { type: 'string', required: true, description: 'new content' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true } } },
      render: (_args: unknown, value: { path: string }) => [{ type: 'text' as const, text: value.path }],
    },
    async execute(args: { file_path: string; new_text: string }, exec) {
      const target = await ctx.fs.resolve(args.file_path)
      // Resolve the mutation intent so the plugin captures the pre-state; the
      // intent itself is a version guard for `editText`, which this stand-in
      // replaces with a whole-file write.
      await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
      const before = await ctx.fs.stat(target)
      await ctx.fs.writeText(target, args.new_text, undefined, exec.signal)
      if (emit === 'stale' && before !== undefined) {
        ctx.emit('fs/observed', target, { kind: 'present', version: before.version }, exec)
      }
      return { path: args.file_path }
    },
  }))
}

/** Read persisted index files directly; only the browser Remote transport is replaced. */
function storePageReader(root: string): ReadPage {
  return async (path, offset, length, signal) => {
    if (signal.aborted) return { kind: 'denied', detail: 'cancelled' }
    try {
      const bytes = await readFile(join(root, path))
      const page = bytes.subarray(offset, offset + length)
      return {
        kind: 'page',
        offset,
        data: Uint8Array.from(page),
        eof: offset + page.byteLength >= bytes.byteLength,
      }
    } catch (error: unknown) {
      if ((error as { readonly code?: string }).code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'denied', detail: error instanceof Error ? error.message : String(error) }
    }
  }
}

test('real tool pipeline: pre-execute short-circuit allow still captures edit, and grep + denied bash stay strictly restorable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-tools-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')

    const adapter = new ToolStepAdapter([
      { id: 'call-grep', name: 'grep', args: { pattern: 'original' } },
      { id: 'call-bash', name: 'bash', args: { command: 'echo blocked' } },
      {
        id: 'call-edit', name: 'edit',
        args: { file_path: file, old_string: 'original bytes', new_string: 'edited bytes' },
      },
    ])
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(CommandRuntime)
    ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
    registerPipelineTools(ctx)
    await ctx.plugin(ToolFs, { read: false, readImage: false, write: true, edit: true, applyPatch: false })

    // Registered BEFORE redo: mimics an approval policy that denies `bash` and
    // short-circuits `edit` to `{ kind: 'allow' }` without calling `next()`.
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'bash') return { kind: 'deny', reason: 'user denied bash' }
      if (exec.name === 'edit') return { kind: 'allow' }
      return next()
    })
    apply(ctx as never)

    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('session-real-tools'), {
      provider: 'mock',
      model: 'mock',
    }, { cwd: home })

    await sendHumanTurn(agent, 'search and edit work.txt')
    assert.equal(await readFile(file, 'utf8'), 'edited bytes', 'the edit tool really wrote the file')

    const target = firstUserSeq(agent)
    const result = await runCommand(ctx, agent, `/redo ${String(target)} files`)
    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(file, 'utf8'), 'original bytes', 'strict restore puts the pre-edit bytes back')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('real tool pipeline: an executed bash call beside edit makes strict file restore refuse', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-real-bash-'))
  try {
    const file = join(home, 'work.txt')
    await writeFile(file, 'original bytes')

    const adapter = new ToolStepAdapter([
      {
        id: 'call-edit', name: 'edit',
        args: { file_path: file, old_string: 'original bytes', new_string: 'edited bytes' },
      },
      { id: 'call-bash', name: 'bash', args: { command: 'echo allowed' } },
    ])
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(CommandRuntime)
    ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
    registerPipelineTools(ctx)
    await ctx.plugin(ToolFs, { read: false, readImage: false, write: true, edit: true, applyPatch: false })
    apply(ctx as never)

    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('session-real-bash'), {
      provider: 'mock',
      model: 'mock',
    }, { cwd: home })

    await sendHumanTurn(agent, 'edit then run bash')
    assert.equal(await readFile(file, 'utf8'), 'edited bytes')

    const target = firstUserSeq(agent)
    const result = await runCommand(ctx, agent, `/redo ${String(target)} files`)
    assert.equal(result.kind, 'error', 'an executed opaque shell tool must block strict restore')
    assert.match(result.text ?? '', /bash/u)
    assert.equal(await readFile(file, 'utf8'), 'edited bytes', 'strict refusal writes no file')

    await whenAllRecorded()
    const evidence = await queryIndexEvidence({
      sessionId: agent.session.id,
      fromTurn: 1,
      throughTurn: 1,
      readPage: storePageReader(join(home, 'redo', 'snapshots')),
      signal: new AbortController().signal,
    })
    assert.equal(evidence.state, 'partial')
    assert.equal(evidence.candidates, 1)
    assert.deepEqual(evidence.opaqueTools, ['bash'])

    const policy = resolveConfirmPolicy({ fileChanges: 'changed' }, evidence)
    assert.equal(policy.mode, 'partial')
    assert.equal(policy.allowStrictRestore, false)
    assert.equal(policy.allowLooseRestore, true)
    assert.deepEqual(policy.note, {
      key: 'confirm.snapshotsPartialTools',
      params: { count: 1 },
      toolNames: ['bash'],
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
