/**
 * Regression net for the composer-deciding half of a retraction click.
 *
 * The click is only honest when the Host actually wrote the replacement. Two
 * shapes have to be told apart, and the difference is invisible to
 * `Session.command()`:
 *
 * - the handler succeeded → a replacement is in the log → the composer may be
 *   refilled and the images staged;
 * - the handler refused (a session that is still answering, a target that left
 *   the context, the protected head, a non-user node) → the log is untouched →
 *   the composer must stay exactly as it was.
 *
 * The success text carries one more thing: the counts a file restore reports,
 * which is the only channel that outcome has. The last tests drive the **real**
 * `/redo` handler and feed its own result to both readers, so a refusal can never
 * read as success and a restore summary is parsed from production text.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { classifyCommandRun, commandRunText } from '../src/client/command-run.ts'
import { parseRestoreSummary } from '../src/protocol.ts'
import { TurnCapture, whenRecorded } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'
import {
  createFakeContext, createLoop, runRedo, StubSession,
  type StubEvent,
} from './support/fake-loop.ts'
import { afterOf } from './support/after.ts'
import { coverage, OBSERVED } from './support/coverage.ts'

// ---------------------------------------------------------------------------
// The mapping itself
// ---------------------------------------------------------------------------

test('a successful handler is the only shape that refills the composer', () => {
  assert.deepEqual(classifyCommandRun({ ok: true, value: { result: { kind: 'success' } } }), { ok: true })
})

test('a handler refusal is reported with the host text it came with', () => {
  const text = 'redo: the session is still answering; retract once the turn has ended'
  assert.deepEqual(
    classifyCommandRun({ ok: true, value: { result: { kind: 'error', text } } }),
    { ok: false, code: 'rejected', message: text },
  )
})

test('an unmatched command is a miss, not a refusal', () => {
  assert.deepEqual(classifyCommandRun({ ok: true, value: undefined }), { ok: false, code: 'command' })
})

test('a transport failure carries the RPC message', () => {
  assert.deepEqual(
    classifyCommandRun({ ok: false, error: { message: 'carrier stopped' } }),
    { ok: false, code: 'rejected', message: 'carrier stopped' },
  )
})

test('the handler text is readable on both outcomes', () => {
  assert.equal(commandRunText({ ok: true, value: { result: { kind: 'success', text: 'redo: restored 1, removed 0, skipped 0' } } }),
    'redo: restored 1, removed 0, skipped 0')
  assert.equal(commandRunText({ ok: true, value: { result: { kind: 'error', text: 'nope' } } }), 'nope')
  assert.equal(commandRunText({ ok: true, value: undefined }), undefined)
  assert.equal(commandRunText({ ok: false, error: { message: 'down' } }), undefined)
})

// ---------------------------------------------------------------------------
// The bridge: the real /redo handler's own result
// ---------------------------------------------------------------------------

/** One answered Turn, so a target exists. */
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
    source: { kind: 'user', rpcId: 'first-rpc' },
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

/**
 * Let the store's queued index writes settle, then remove the fixture home.
 *
 * A `turn/end` schedules its Turn index on the Session's write chain without
 * blocking the log, so a teardown that removes the directory immediately can race
 * a `mkdir` and fail with `EBUSY`. This was a real flake (roughly one run in ten);
 * the production reader waits with the same call before it reads the range.
 *
 * @param root - fixture temp home.
 */
async function settleThenRemove(root: string): Promise<void> {
  await whenRecorded('session-command')
  await rm(root, { recursive: true, force: true })
}

/** Install the plugin over one temp home and a loop over a fresh session. */
function harness(root: string) {
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(root, ...segments)],
    ['fs', { processPath: (target: { path?: string }) => target.path }],
  ])
  const { context, dispatch, commands } = createFakeContext(services)
  apply(context as unknown as Context)
  const session = new StubSession('session-command', storedLog())
  const loop = createLoop(session, dispatch, { lastTurn: 1 })
  return { commands, session, loop }
}

test("the plugin's own refusal never reaches the composer as success", async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-command-'))
  try {
    const { commands, session, loop } = harness(root)
    // Another window retracted meanwhile: the surface no longer holds seq 3.
    const nodes = session.surface.nodes as number[]
    nodes.splice(1, 1)

    const result = await runRedo(commands, loop.agent, '3')

    assert.equal(result.kind, 'error', 'the host must refuse a target that left the context')
    const verdict = classifyCommandRun({ ok: true, value: { result } as never })
    assert.equal(verdict.ok, false, 'a refusal must never refill the composer')
    assert.equal(verdict.ok === false && verdict.message, result.text)
  } finally {
    await settleThenRemove(root)
  }
})

test('a legal target settles as success and reports the replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-command-'))
  try {
    const { commands, session, loop } = harness(root)

    const result = await runRedo(commands, loop.agent, '3')

    assert.equal(result.kind, 'success')
    assert.deepEqual(classifyCommandRun({ ok: true, value: { result } as never }), { ok: true })
    assert.equal(typeof result.sourceEventSeq, 'number')
    assert.equal(session.events[result.sourceEventSeq as number]?.type, 'system/message')
  } finally {
    await settleThenRemove(root)
  }
})

test('a restore-only run reports counts the client can read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-command-counts-'))
  try {
    const file = join(root, 'code.js')
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    await writeFile(file, 'original')
    const capture = new TurnCapture(config, 'session-command', 1, () => {})
    capture.capture(file)
    await capture.settled()
    await writeFile(file, 'written by turn 1')
    capture.recordAfter(file, await afterOf(file))
    await capture.close(OBSERVED)
    const { commands, loop } = harness(root)
    const before = loop.session.events.length

    const result = await runRedo(commands, loop.agent, '3 restore')

    assert.equal(result.kind, 'success', result.text)
    assert.deepEqual(parseRestoreSummary(commandRunText({ ok: true, value: { result } as never })), {
      restored: 1, removed: 0, skipped: 0,
    })
    assert.deepEqual(loop.session.events.slice(before), [], 'restore-only must not touch the log')
  } finally {
    await settleThenRemove(root)
  }
})

test('a refused restore keeps the host reason intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-command-nofiles-'))
  try {
    const { commands, loop } = harness(root)

    const result = await runRedo(commands, loop.agent, '3 restore')

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /no file snapshots/)
    // The client must show that reason rather than a generic "no such command".
    const verdict = classifyCommandRun({ ok: true, value: { result } as never })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.ok === false && verdict.code, 'rejected')
    assert.equal(verdict.ok === false && verdict.message, result.text)
  } finally {
    await settleThenRemove(root)
  }
})
