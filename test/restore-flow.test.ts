/**
 * The retraction and file-restore paths, driven the way the buttons drive them.
 *
 * A rewind retracts a **span**, so restoring only the target Turn's snapshot
 * would leave the workspace describing work the model no longer remembers: a
 * later Turn may have edited a file the target never touched, or created one
 * that has to disappear. What these tests pin, through the real store and real
 * files:
 *
 * - every Turn from the target's onward is merged back, earliest pre-state per
 *   path, in one pass;
 * - a retraction that cannot put the files back is **refused before the
 *   replacement is written**, so the conversation and the workspace never
 *   disagree about what happened;
 * - a `restore`-only click moves files and writes no event at all;
 * - a Turn whose files were changed by a terminal command has no snapshot, and
 *   the command says so instead of reporting a clean restore.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { parseRestoreSummary } from '../src/protocol.ts'
import { TurnCapture } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'
import {
  createFakeContext, createLoop, runRedo, StubSession,
  type LoopOptions, type StubEvent,
} from './support/fake-loop.ts'

/** Seq of the first Turn's human message; the second Turn's is {@link SECOND_USER}. */
const FIRST_USER = 3
const SECOND_USER = 9

/**
 * Two answered Turns, so a restore has a range to merge.
 * @returns the stored events, rebuilt into a surface by {@link StubSession}.
 */
function twoTurnLog(): StubEvent[] {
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
    content: [{ type: 'text', text: 'first question' }],
    source: { kind: 'user', rpcId: 'first-rpc' },
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'first answer' }] },
  }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', { turn: 2 })
  push('step/start', { turn: 2, step: 1 })
  push('user/message', {
    turn: 2,
    step: 1,
    role: 'user',
    content: [{ type: 'text', text: 'second question' }],
    source: { kind: 'user', rpcId: 'second-rpc' },
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 2,
    step: 1,
    message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'second answer' }] },
  }, { surfaceOp: 'append' })
  push('step/end', { turn: 2, step: 1 })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  return events
}

/** Install the plugin over one temp home and a loop over `stored`. */
function harness(root: string, stored: readonly StubEvent[], options: LoopOptions = {}, maxFileBytes?: number) {
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(root, ...segments)],
    ['fs', { processPath: (target: { path?: string }) => target.path }],
  ])
  const { context, dispatch, commands } = createFakeContext(services)
  apply(context as unknown as Context, maxFileBytes === undefined ? undefined : { maxFileBytes })
  const session = new StubSession('session-restore', stored)
  const lastTurn = Math.max(...stored.filter(event => event.type === 'turn/start')
    .map(event => (event.data as { turn: number }).turn))
  const loop = createLoop(session, dispatch, { lastTurn, ...options })
  const config: StoreConfig = {
    root: join(root, 'redo', 'snapshots'),
    maxBytes: maxFileBytes ?? 2 * 1024 * 1024,
  }
  return { context, dispatch, commands, session, loop, config }
}

/** One path a seeded Turn is about to change. */
interface SeededFile {
  /** Absolute path the Turn writes. */
  readonly path: string
  /** Content before the Turn, or null when the Turn creates the file. */
  readonly before: string | null
  /** Content after the Turn, or null when the Turn deletes the file. */
  readonly after: string | null
}

/**
 * Record one Turn's capture the way the fs intents do: capture every pre-state
 * in one Turn recorder, then let the Turn's writes happen.
 *
 * One recorder per Turn, on purpose: a Turn's index is written once, so two
 * separate recorders for the same Turn would let the second overwrite the
 * first — exactly the bookkeeping a retraction must not depend on.
 *
 * @param config - store root and copy cap.
 * @param turn - Turn that is about to write.
 * @param files - the paths it writes, with their before and after states.
 */
async function seedTurn(config: StoreConfig, turn: number, files: readonly SeededFile[]): Promise<void> {
  for (const file of files) {
    if (file.before === null) await rm(file.path, { force: true })
    else await writeFile(file.path, file.before)
  }
  const capture = new TurnCapture(config, 'session-restore', turn, () => {})
  for (const file of files) capture.capture(file.path)
  await capture.settled()
  await capture.close()
  for (const file of files) {
    if (file.after === null) await rm(file.path, { force: true })
    else await writeFile(file.path, file.after)
  }
}

/** Whether a path exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Wait until `predicate` holds.
 *
 * A manually driven loop runs one case per `runTurn()`, and the assertion is
 * about what the command did **before** it asked for that turn, so the test has
 * to observe the boundary instead of guessing a number of ticks.
 * @param predicate - condition to wait for.
 */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('the condition never held')
}

// ---------------------------------------------------------------------------
// Retraction + restore
// ---------------------------------------------------------------------------

test('a retraction restores every Turn from the target onward, merged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-range-'))
  try {
    const early = join(root, 'early.txt')
    const late = join(root, 'late.txt')
    const created = join(root, 'created.txt')
    const stored = twoTurnLog()
    // Turn 1 edits `early`; Turn 2 edits `late` and creates `created`.
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: early, before: 'before turn 1', after: 'after turn 1' }])
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 2, [
      { path: late, before: 'before turn 2', after: 'after turn 2' },
      { path: created, before: null, after: 'made in turn 2' },
    ])

    const { commands, session, loop } = harness(root, stored)
    const from = session.events.length
    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)

    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(early, 'utf8'), 'before turn 1', "the target Turn's own edit is undone")
    assert.equal(await readFile(late, 'utf8'), 'before turn 2', 'a later Turn is undone too')
    assert.equal(await exists(created), false, 'a file a later Turn created is removed')
    // The conversation is retracted as well: one replacement, nothing after it.
    const events = session.events.slice(from).filter(event => event.type !== 'agent/inbox/spliced')
    assert.deepEqual(events.map(event => event.type), [
      'turn/start', 'step/start', 'system/message', 'step/end', 'turn/end',
    ])
    // The counts ride the result text, which is how the row reports them.
    assert.deepEqual(parseRestoreSummary(result.text), { restored: 2, removed: 1, skipped: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a retraction whose files cannot be restored keeps the conversation intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-refuse-'))
  try {
    const file = join(root, 'huge.txt')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 8 }, 1, [{ path: file, before: 'x'.repeat(64), after: 'y'.repeat(64) }])
    const { commands, session, loop } = harness(root, twoTurnLog(), {}, 8)
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /too large/)
    // The pre-flight runs before the loop is asked for a turn, so a refusal that
    // needs no write costs no event at all: no `turn/start`, no `turn/end`, and
    // certainly no empty `aborted` turn for the user to read past.
    assert.deepEqual(session.events.slice(from), [], 'a refused pre-flight must write nothing')
    // A refused restore writes no replacement and touches no file: the two
    // facts must never disagree.
    assert.equal(await readFile(file, 'utf8'), 'y'.repeat(64))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a Turn whose files were changed by a terminal command is reported, not faked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-shell-'))
  try {
    const file = join(root, 'shell.txt')
    await writeFile(file, 'written by a terminal command')
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /terminal commands cannot be restored/)
    assert.deepEqual(session.events.slice(from), [], 'a shell-only Turn is refused before any turn opens')
    assert.equal(await readFile(file, 'utf8'), 'written by a terminal command')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a write that fails after the pre-flight refuses the retraction and lands no replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-apply-fail-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    // Manual drive: the test has to act between the pre-flight plan and the
    // apply that consumes it, which is exactly the window the turn opens in.
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const pending = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    // The sentinel is queued only once the plan exists, so its arrival is the
    // signal that the copies were already classified.
    await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
    await rm(file, { force: true })
    await mkdir(file)
    await loop.runTurn()
    const result = await pending

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /write failed/)
    // The plan said yes, the disk said no: the conversation keeps its messages,
    // and only the turn the loop opened for the sentinel was cancelled.
    assert.equal(session.events.slice(from).some(event => event.type === 'system/message'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Restore only
// ---------------------------------------------------------------------------

test('a restore-only click moves the files and writes no event', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-onlyfiles-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)

    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(file, 'utf8'), 'original')
    assert.deepEqual(session.events.slice(from), [], 'restore-only must not rewrite the conversation')
    assert.deepEqual(parseRestoreSummary(result.text), { restored: 1, removed: 0, skipped: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('restore-only refuses a Turn with no snapshots instead of pretending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-onlyfiles-empty-'))
  try {
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /no file snapshots/)
    assert.deepEqual(session.events.slice(from), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// The retry path stays a plain rewind
// ---------------------------------------------------------------------------

test('a retry rewinds inside the turn it sends and lands one replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-send-'))
  try {
    const { session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    loop.agent.send({
      id: 'retry',
      role: 'user',
      content: [{ type: 'text', text: 'first question, again' }],
      source: { kind: 'user', rpcId: `redo:${String(FIRST_USER)}:5f2b1c0e` },
    } as never, 'next-turn', true)
    await loop.agent.whenIdle()

    const replacements = session.events.slice(from).filter(event => event.type === 'system/message')
    assert.equal(replacements.length, 1, 'the rewind must land exactly once')
    // The user's new message is written after the replacement, so it survives.
    const types = session.events.slice(from)
      .filter(event => event.type !== 'agent/inbox/spliced')
      .map(event => event.type)
    assert.deepEqual(types, ['turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a retry leaves the workspace alone even when its request id asks for files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-send-plain-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    const { session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    loop.agent.send({
      id: 'retry',
      role: 'user',
      content: [{ type: 'text', text: 'first question, again' }],
      // The retired `files:` word: recovery and restore both live on `/redo
      // <seq> files` now, and this path must not grow a second, laxer copy of
      // that rule. The id still names a target, so the rewind itself runs.
      source: { kind: 'user', rpcId: `redo:${String(FIRST_USER)}:files:5f2b1c0e` },
    } as never, 'next-turn', true)
    await loop.agent.whenIdle()

    assert.equal(await readFile(file, 'utf8'), 'written by turn 1')
    assert.equal(session.events.slice(from).filter(event => event.type === 'system/message').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a retry names any Turn as its target and leaves later Turns alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-send-late-'))
  try {
    const early = join(root, 'early.txt')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: early, before: 'before turn 1', after: 'after turn 1' }])
    const { session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    loop.agent.send({
      id: 'retry',
      role: 'user',
      content: [{ type: 'text', text: 'second question, again' }],
      source: { kind: 'user', rpcId: `redo:${String(SECOND_USER)}:5f2b1c0e` },
    } as never, 'next-turn', true)
    await loop.agent.whenIdle()

    // Turn 1's work is still in the workspace: a retry moves the conversation,
    // never the files of a Turn it did not reach.
    assert.equal(await readFile(early, 'utf8'), 'after turn 1')
    assert.equal(session.events.slice(from).filter(event => event.type === 'system/message').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

