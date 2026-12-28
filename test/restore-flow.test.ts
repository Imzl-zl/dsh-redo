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
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

import { apply } from '../src/index.ts'
import { parseRestoreSummary } from '../src/protocol.ts'
import { listTurns, readBoundary, readSnapshotRange, readTurnSnapshot, recordEmptyTurn, sweepRetention, TurnCapture, whenRecorded } from '../src/record.ts'
import type { TurnCoverage } from '../src/index-format.ts'
import type { StoreConfig } from '../src/snapshot.ts'
import {
  createFakeContext, createLoop, runRedo, StubSession,
  type LoopOptions, type StubEvent,
} from './support/fake-loop.ts'
import { afterOf } from './support/after.ts'
import { coverage, OBSERVED } from './support/coverage.ts'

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

/**
 * Let the store's queued index writes settle, then remove the fixture home.
 *
 * A `turn/end` schedules its index write on the Session's chain without blocking
 * the log, so a test that removes its temp directory immediately can race a
 * `mkdir` that has not happened yet.
 * @param root - fixture temp home.
 */
async function settleThenRemove(root: string): Promise<void> {
  await whenRecorded('session-restore')
  await rm(root, { recursive: true, force: true })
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
  for (const file of files) {
    if (file.after === null) await rm(file.path, { force: true })
    else await writeFile(file.path, file.after)
  }
  // The Turn's proven post-state is what its tools left on disk.
  for (const file of files) capture.recordAfter(file.path, await afterOf(file.path))
  await capture.close(OBSERVED)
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
 * Record one Turn of the fixture session that changed no files.
 *
 * The two-Turn fixture retracts from Turn 1, so Turn 2 is part of the span. A
 * Turn with no index at all is "unknown"; an empty record with no tool run is
 * "known unchanged", which is what makes the span provable.
 * @param root - fixture temp home.
 * @param turn - Turn number to record.
 */
async function seedEmptyTurn(root: string, turn: number, facts: Partial<TurnCoverage> = {}): Promise<void> {
  await recordEmptyTurn(
    { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 },
    'session-restore',
    turn,
    coverage(facts),
  )
}

/**
 * Create a directory link. Windows uses a junction (no elevation needed);
 * POSIX a directory symlink. Both make the same nominal child path resolve into
 * another directory, which is the write-through this plugin must refuse.
 * @param target - existing absolute directory.
 * @param linkPath - path to create.
 */
async function directoryLink(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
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

/** Fail instead of hanging when a command never settles. */
async function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`the command did not settle within ${String(ms)}ms`)) }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** One human prompt, as the Host hands it to the loop. */
function humanMessage(id: string): UserMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: 'hello again' }],
    source: { kind: 'user', rpcId: `${id}-rpc` },
  } as unknown as UserMessage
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

    // The retraction Turn's own restore writes are captured like any other
    // mutation of that Turn: its record states what each rewrite left behind,
    // so a later, wider retraction can merge through it instead of refusing.
    await whenRecorded('session-restore')
    const written = await readTurnSnapshot({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 'session-restore', 3)
    assert.ok(written !== undefined, 'the retraction Turn still records its own state')
    assert.equal(written.coverage?.selfRestored, false, 'restore writes are captured, not an unprovable gap')
    assert.deepEqual(
      written.entries.map(entry => [entry.path, entry.after?.kind]),
      [[early, 'file'], [late, 'file'], [created, 'absent']],
      'the restore Turn records the restored state of every path it rewrote',
    )
    assert.deepEqual(
      written.entries.find(entry => entry.path === early)?.after,
      await afterOf(early),
      'the recorded after side is the captured pre-Turn state now on disk',
    )
    const range = await readSnapshotRange({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 'session-restore', 3, 3)
    assert.equal(range.integrity.kind, 'complete', 'the restore Turn is a provable link in the chain')
  } finally {
    await settleThenRemove(root)
  }
})

/** Three answered Turns, so a wider retraction can merge through a retraction Turn. */
function threeTurnLog(): StubEvent[] {
  const events = twoTurnLog()
  const push = (type: string, data: unknown, extra: Omit<Partial<StubEvent>, 'seq'> = {}): void => {
    events.push({ seq: events.length, time: 1, type, data, ...extra })
  }
  push('turn/start', { turn: 3 })
  push('step/start', { turn: 3, step: 1 })
  push('user/message', {
    turn: 3,
    step: 1,
    role: 'user',
    content: [{ type: 'text', text: 'third question' }],
    source: { kind: 'user', rpcId: 'third-rpc' },
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 3,
    step: 1,
    message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'third answer' }] },
  }, { surfaceOp: 'append' })
  push('step/end', { turn: 3, step: 1 })
  push('turn/end', { turn: 3, reason: { kind: 'completed' } })
  return events
}

test('a wider retraction after an earlier retraction merges through the restore Turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-rewind-twice-'))
  try {
    const shared = join(root, 'shared.txt')
    const made = join(root, 'made.txt')
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    await seedTurn(config, 1, [{ path: shared, before: 'base', after: 'after turn 1' }])
    await seedTurn(config, 2, [
      { path: shared, before: 'after turn 1', after: 'after turn 2' },
      { path: made, before: null, after: 'made in turn 2' },
    ])
    await seedTurn(config, 3, [{ path: shared, before: 'after turn 2', after: 'after turn 3' }])

    const { commands, loop } = harness(root, threeTurnLog())
    // Turn 2's message is seq 9: retracting it restores `shared` to the state
    // after Turn 1 and deletes the file Turn 2 created.
    const first = await runRedo(commands, loop.agent, `${String(SECOND_USER)} files`)
    assert.equal(first.kind, 'success', first.text)
    assert.equal(await readFile(shared, 'utf8'), 'after turn 1')
    await assert.rejects(readFile(made, 'utf8'), { code: 'ENOENT' })

    // The retraction Turn is now between Turn 1 and the workspace. Retracting
    // Turn 1 must merge through it: before Turn 1 the path was `base`.
    const second = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(second.kind, 'success', second.text)
    assert.equal(await readFile(shared, 'utf8'), 'base')
    await assert.rejects(readFile(made, 'utf8'), { code: 'ENOENT' })
  } finally {
    await settleThenRemove(root)
  }
})

test('a retraction whose files cannot be restored keeps the conversation intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-refuse-'))
  try {
    const file = join(root, 'huge.txt')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 8 }, 1, [{ path: file, before: 'x'.repeat(64), after: 'y'.repeat(64) }])
    await seedEmptyTurn(root, 2)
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
    await settleThenRemove(root)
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
    await settleThenRemove(root)
  }
})

test('a path replaced after the pre-flight refuses the retraction and lands no replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-apply-fail-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    // Manual drive: the test has to act between the pre-flight plan and the
    // apply that consumes it, which is exactly the window the turn opens in.
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const pending = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    // The sentinel is queued only once the plan exists, so its arrival is the
    // signal that the copies were already classified.
    await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
    // The apply re-verifies the identity it planned against: a directory now
    // occupies the file's name, so writing through it would be wrong.
    await rm(file, { force: true })
    await mkdir(file)
    await loop.runTurn()
    const result = await pending

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /is not a regular file/)
    // The plan said yes, the disk said no: the conversation keeps its messages,
    // and only the turn the loop opened for the sentinel was cancelled.
    assert.equal(session.events.slice(from).some(event => event.type === 'system/message'), false)
    assert.equal((await stat(file)).isDirectory(), true, 'the replacement directory must not be written through')
  } finally {
    await settleThenRemove(root)
  }
})

test('a file changed between the pre-flight and the apply refuses with zero writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-apply-replan-'))
  try {
    const first = join(root, 'first.txt')
    const second = join(root, 'second.txt')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [
      { path: first, before: 'first before', after: 'first after' },
      { path: second, before: 'second before', after: 'second after' },
    ])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const pending = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
    // The user edits the second file while the first would still be restored by
    // the pre-flighted plan: the fresh classification must refuse before writing
    // anything, not restore the first and then skip the second.
    await writeFile(second, 'user edit after planning')
    await loop.runTurn()
    const result = await pending

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /changed since the turn/)
    assert.equal(await readFile(first, 'utf8'), 'first after', 'no path may be written when the span is refused at apply time')
    assert.equal(await readFile(second, 'utf8'), 'user edit after planning')
    assert.equal(
      session.events.slice(from).some(event => event.type === 'system/message'),
      false,
      'the conversation keeps its messages',
    )
  } finally {
    await settleThenRemove(root)
  }
})

// ---------------------------------------------------------------------------
// One destructive operation owns the agent
// ---------------------------------------------------------------------------

test('two files retractions cannot both own the agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-owner-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    // Both clicks reach the handler before either pre-flight has finished
    // reading. Only one may acquire the agent's destructive-operation slot; the
    // loser must be refused synchronously rather than queue a second wake.
    const first = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    const second = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)

    await waitFor(() => loop.agent.inbox.nextTurn.length > 0)
    const queued = loop.agent.inbox.nextTurn.length
    // Drive whatever wake exists until the loop is at rest. A refused command
    // must never have queued one of its own.
    for (let attempt = 0; attempt < 4 && loop.agent.inbox.nextTurn.length > 0; attempt += 1) {
      await loop.runTurn()
    }
    const won = await within(first)
    const refused = await within(second)

    assert.equal(queued <= 1, true, `only the owner may queue a wake, saw ${String(queued)}`)
    assert.equal(refused.kind, 'error')
    assert.match(refused.text ?? '', /already running/)
    assert.equal(won.kind, 'success', won.text)
    assert.equal(await readFile(file, 'utf8'), 'original', 'the winner applies the pre-flighted plan exactly once')
    const appended = session.events.slice(from).filter(event => event.type !== 'agent/inbox/spliced')
    assert.equal(
      appended.filter(event => event.type === 'system/message').length,
      1,
      'exactly one replacement may be written',
    )
    assert.equal(
      appended.some(event => event.type === 'user/message'),
      false,
      'no sentinel may be admitted as model-visible input',
    )
    assert.deepEqual(loop.agent.inbox.nextTurn, [], 'the owner cleans only its own sentinel')
  } finally {
    await settleThenRemove(root)
  }
})

test('a restore-only click cannot run beside a files retraction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-owner-mixed-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const first = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    const second = runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)

    await waitFor(() => loop.agent.inbox.nextTurn.length > 0)
    for (let attempt = 0; attempt < 4 && loop.agent.inbox.nextTurn.length > 0; attempt += 1) {
      await loop.runTurn()
    }
    const won = await within(first)
    const refused = await within(second)

    assert.equal(refused.kind, 'error', 'restore-only must not write files beside a retraction')
    assert.match(refused.text ?? '', /already running/)
    assert.equal(won.kind, 'success', won.text)
    assert.equal(await readFile(file, 'utf8'), 'original')
    assert.equal(
      session.events.slice(from).filter(event => event.type === 'system/message').length,
      1,
      'the retraction still lands exactly one replacement',
    )
  } finally {
    await settleThenRemove(root)
  }
})

test('a restore-only click cannot run beside a conversation-only retraction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-owner-plain-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const first = runRedo(commands, loop.agent, String(FIRST_USER))
    const second = runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)

    await waitFor(() => loop.agent.inbox.nextTurn.length > 0)
    for (let attempt = 0; attempt < 4 && loop.agent.inbox.nextTurn.length > 0; attempt += 1) {
      await loop.runTurn()
    }
    const won = await within(first)
    const refused = await within(second)

    assert.equal(refused.kind, 'error', 'restore-only must not write files beside a retraction')
    assert.match(refused.text ?? '', /already running/)
    assert.equal(won.kind, 'success', won.text)
    assert.equal(await readFile(file, 'utf8'), 'written by turn 1', 'a conversation-only retraction leaves the workspace alone')
    assert.equal(
      session.events.slice(from).filter(event => event.type === 'system/message').length,
      1,
      'the retraction still lands exactly one replacement',
    )
  } finally {
    await settleThenRemove(root)
  }
})

test('a message that arrives while the retraction is pre-flighting is not swallowed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-owner-input-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [{ path: file, before: 'original', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const pending = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    // The pre-flight is the one read-only pass that runs before the sentinel is
    // queued. A human prompt that lands in that window keeps its claim: the
    // command must refuse instead of retracting around it.
    loop.agent.send(humanMessage('arrived-first'), 'next-turn', true)

    let result: Awaited<ReturnType<typeof runRedo>> | undefined
    let timedOut = false
    try {
      result = await within(pending, 3000)
    } catch {
      timedOut = true
    } finally {
      // An implementation that queued its sentinel anyway is left waiting for a
      // turn nobody asked for; drain it so the assertion below reports the real
      // failure instead of the test hanging.
      if (timedOut && loop.agent.inbox.nextTurn.length > 0) {
        try {
          await loop.runTurn()
        } catch {
          // The stub contains a failed turn at its driver boundary.
        }
      }
    }

    assert.equal(timedOut, false, 'the command kept waiting instead of refusing after a message arrived')
    assert.equal(result?.kind, 'error')
    assert.match(result?.text ?? '', /nothing was retracted/)
    assert.deepEqual(
      session.events.slice(from).filter(event => event.type !== 'agent/inbox/spliced'),
      [],
      'a refused retraction writes no event and opens no turn',
    )
    assert.deepEqual(loop.agent.inbox.nextTurn.map(message => message.id), ['arrived-first'])
    assert.equal(await readFile(file, 'utf8'), 'written by turn 1', 'a refused retraction writes no file')

    // The user's message still runs as the ordinary turn it looks like.
    await loop.runTurn()
    assert.equal(
      session.events.slice(from).some(event => event.type === 'user/message'),
      true,
      "the user's message must still be sent",
    )
  } finally {
    await settleThenRemove(root)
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
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)

    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(file, 'utf8'), 'original')
    assert.deepEqual(session.events.slice(from), [], 'restore-only must not rewrite the conversation')
    assert.deepEqual(parseRestoreSummary(result.text), { restored: 1, removed: 0, skipped: 0 })
  } finally {
    await settleThenRemove(root)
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
    await settleThenRemove(root)
  }
})

// ---------------------------------------------------------------------------
// The retry path stays a plain rewind
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// R6: regeneration is the Host's own mode, driven from durable content
// ---------------------------------------------------------------------------

test('a retry rewinds and sends the original content inside one turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-retry-'))
  try {
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} retry`)

    assert.equal(result.kind, 'success', result.text)
    const types = session.events.slice(from)
      .filter(event => event.type !== 'agent/inbox/spliced')
      .map(event => event.type)
    assert.deepEqual(types, [
      'turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end',
    ], 'the replacement lands before the new message, and the turn is not cancelled')
    // The message the Host sent is the target's own content, read back from the
    // log — not a client-supplied copy and not a sentinel.
    const appended = session.events.slice(from).find(event => event.type === 'user/message')
    assert.deepEqual(
      (appended?.data as { content: readonly unknown[] }).content,
      [{ type: 'text', text: 'first question' }],
    )
  } finally {
    await settleThenRemove(root)
  }
})

for (const mode of ['retry-files', 'files']) {
  test(`${mode} leaves files and surface untouched on cancellation during request preparation`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-redo-cancel-'))
    try {
      const file = join(root, 'notes')
      const { commands, context, session, loop, config } = harness(root, twoTurnLog())
      await seedTurn(config, 1, [{ path: file, before: 'original', after: 'current' }])
      await seedEmptyTurn(root, 2)
      const surface = [...session.surface.nodes]
      context.on('agent/request', async () => {
        loop.agent.cancel({ kind: 'hook', reason: 'user cancellation' }, { keepInbox: true })
        return { provider: 'mock', model: 'mock' }
      })
      const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} ${mode}`)
      assert.equal(await readFile(file, 'utf8'), 'current')
      assert.deepEqual(session.surface.nodes, surface)
      assert.equal(result.kind, 'error')
    } finally {
      await settleThenRemove(root)
    }
  })
}

test('retry-files restores the workspace before it sends the original content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-retry-files-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [
      { path: file, before: 'original', after: 'written by turn 1' },
    ])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} retry-files`)

    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(file, 'utf8'), 'original', 'the strict restore ran before the send')
    const types = session.events.slice(from)
      .filter(event => event.type !== 'agent/inbox/spliced')
      .map(event => event.type)
    assert.deepEqual(types, [
      'turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end',
    ])
  } finally {
    await settleThenRemove(root)
  }
})

test('a retry of a later message leaves an earlier turn\'s files alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-retry-late-'))
  try {
    const early = join(root, 'early.txt')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [
      { path: early, before: 'before turn 1', after: 'after turn 1' },
    ])
    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(SECOND_USER)} retry`)

    assert.equal(result.kind, 'success', result.text)
    // Turn 1's work is still in the workspace: a retry moves the conversation,
    // never the files of a Turn it did not reach.
    assert.equal(await readFile(early, 'utf8'), 'after turn 1')
    assert.equal(
      session.events.slice(from).filter(event => event.type === 'system/message').length,
      1,
    )
    const appended = session.events.slice(from).find(event => event.type === 'user/message')
    assert.deepEqual(
      (appended?.data as { content: readonly unknown[] }).content,
      [{ type: 'text', text: 'second question' }],
    )
  } finally {
    await settleThenRemove(root)
  }
})

// R3 at the command level: the pre-flight identity is bound to the write
// ---------------------------------------------------------------------------

test('a parent junction swapped in after the pre-flight is not written through', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-junction-'))
  try {
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const work = join(root, 'work')
    await mkdir(work)
    const file = join(work, 'code.js')
    await seedTurn(config, 1, [{ path: file, before: 'before the turn', after: 'written by turn 1' }])
    await seedEmptyTurn(root, 2)
    const { commands, session, loop } = harness(root, twoTurnLog(), { manual: true })
    const from = session.events.length

    const pending = runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
    // The pre-flight recorded the identity of `work`. Replace it with a junction
    // before the request hook applies the plan.
    const decoy = join(root, 'decoy')
    await mkdir(decoy)
    const decoyFile = join(decoy, 'code.js')
    await writeFile(decoyFile, 'decoy bytes that must not change')
    await rename(work, join(root, 'work-real'))
    await directoryLink(decoy, work)

    await loop.runTurn()
    const result = await pending

    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /symlink/)
    assert.equal(await readFile(decoyFile, 'utf8'), 'decoy bytes that must not change')
    assert.equal(await readFile(join(root, 'work-real', 'code.js'), 'utf8'), 'written by turn 1')
    assert.equal(
      session.events.slice(from).some(event => event.type === 'system/message'),
      false,
      'a refused apply writes no replacement',
    )
  } finally {
    await settleThenRemove(root)
  }
})

// ---------------------------------------------------------------------------
// R4 at the command level: range completeness
// ---------------------------------------------------------------------------

test('a reclaimed target Turn refuses the strict retraction instead of restoring the wrong span', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-swept-'))
  try {
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const early = join(root, 'early.txt')
    const late = join(root, 'late.txt')
    await seedTurn(config, 1, [{ path: early, before: 'early before', after: 'early after' }])
    await seedTurn(config, 2, [{ path: late, before: 'late before', after: 'late after' }])
    // The store's own retention reclaims Turn 1's snapshot before the click.
    await sweepRetention(config, { keepTurns: 1, keepDays: 3650 })
    assert.deepEqual(await listTurns(config, 'session-restore'), [2])
    assert.deepEqual(await readBoundary(config, 'session-restore'), {
      version: 1,
      sessionId: 'session-restore',
      retainedFromTurn: 2,
    })

    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const strict = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(strict.kind, 'error')
    assert.match(strict.text ?? '', /reclaimed by retention/)
    assert.deepEqual(session.events.slice(from), [], 'the strict refusal opens no turn and writes nothing')
    assert.equal(await readFile(early, 'utf8'), 'early after', "the target Turn's work is still there")

    // The loose half restores what it can prove and says the span is incomplete.
    const loose = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.match(loose.text ?? '', /range incomplete/)
    assert.deepEqual(parseRestoreSummary(loose.text), { restored: 1, removed: 0, skipped: 0 })
    assert.equal(await readFile(late, 'utf8'), 'late before')
    assert.equal(await readFile(early, 'utf8'), 'early after')
  } finally {
    await settleThenRemove(root)
  }
})

test('a target index that is missing while later ones remain is not a success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-missing-index-'))
  try {
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const early = join(root, 'early.txt')
    const late = join(root, 'late.txt')
    await seedTurn(config, 1, [{ path: early, before: 'early before', after: 'early after' }])
    await seedTurn(config, 2, [{ path: late, before: 'late before', after: 'late after' }])
    // A lost index, not a retention decision: no boundary explains it.
    await rm(join(config.root, 'index', encodeURIComponent('session-restore'), '1.json'), { force: true })

    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const strict = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(strict.kind, 'error')
    assert.match(strict.text ?? '', /turn 1 has no index/)
    assert.deepEqual(session.events.slice(from), [])
    assert.equal(await readFile(early, 'utf8'), 'early after')

    const loose = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.match(loose.text ?? '', /range incomplete/)
    assert.equal(await readFile(late, 'utf8'), 'late before')
    assert.equal(await readFile(early, 'utf8'), 'early after', 'the unprovable Turn is not guessed at')
  } finally {
    await settleThenRemove(root)
  }
})

test('a corrupt index is reported as unreadable, not skipped as unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-corrupt-'))
  try {
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const early = join(root, 'early.txt')
    const late = join(root, 'late.txt')
    await seedTurn(config, 1, [{ path: early, before: 'early before', after: 'early after' }])
    await seedTurn(config, 2, [{ path: late, before: 'late before', after: 'late after' }])
    await writeFile(join(config.root, 'index', encodeURIComponent('session-restore'), '2.json'), '{truncated')

    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length

    const strict = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(strict.kind, 'error')
    assert.match(strict.text ?? '', /index is unreadable/)
    assert.deepEqual(session.events.slice(from), [])
    assert.equal(await readFile(late, 'utf8'), 'late after')

    const loose = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.match(loose.text ?? '', /range incomplete/)
    assert.equal(await readFile(early, 'utf8'), 'early before')
    assert.equal(await readFile(late, 'utf8'), 'late after', 'the corrupt Turn is not applied')
  } finally {
    await settleThenRemove(root)
  }
})

test('a pure-text Turn of the span is provable, while a shell-only Turn is refused', async () => {
  const strictRoot = await mkdtemp(join(tmpdir(), 'dsh-redo-text-'))
  try {
    const config = { root: join(strictRoot, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const file = join(strictRoot, 'code.js')
    await seedTurn(config, 1, [{ path: file, before: 'before the turn', after: 'written by turn 1' }])
    // Turn 2 ran no tool at all: "changed nothing" is a fact, not a guess.
    await seedEmptyTurn(strictRoot, 2)
    const { commands, session, loop } = harness(strictRoot, twoTurnLog())
    const from = session.events.length

    const result = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(result.kind, 'success', result.text)
    assert.equal(await readFile(file, 'utf8'), 'before the turn')
    assert.equal(
      session.events.slice(from).filter(event => event.type === 'system/message').length,
      1,
    )
  } finally {
    await rm(strictRoot, { recursive: true, force: true })
  }

  const shellRoot = await mkdtemp(join(tmpdir(), 'dsh-redo-shell-span-'))
  try {
    const config = { root: join(shellRoot, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const file = join(shellRoot, 'code.js')
    await seedTurn(config, 1, [{ path: file, before: 'before the turn', after: 'written by turn 1' }])
    // Turn 2 ran tools this store did not capture: a terminal command may have
    // changed files, so the span cannot be proven complete.
    await seedEmptyTurn(shellRoot, 2, { opaqueTools: ['pwsh'] })
    const { commands, session, loop } = harness(shellRoot, twoTurnLog())
    const from = session.events.length

    const strict = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)
    assert.equal(strict.kind, 'error')
    assert.match(strict.text ?? '', /terminal commands/)
    assert.deepEqual(session.events.slice(from), [])
    assert.equal(await readFile(file, 'utf8'), 'written by turn 1')

    const loose = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.match(loose.text ?? '', /range incomplete/)
    assert.equal(await readFile(file, 'utf8'), 'before the turn')
  } finally {
    await rm(shellRoot, { recursive: true, force: true })
  }
})

test('a mixed exec-host and missing-copy span refuses the strict retraction with both reasons', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-mixed-'))
  try {
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const local = join(root, 'local.txt')
    await writeFile(local, 'local before')
    const capture = new TurnCapture(config, 'session-restore', 1, () => {})
    capture.capture(local)
    await capture.settled()
    capture.noteUnrestorable('/srv/app/shared.txt', 'exec-host')
    await writeFile(local, 'local after')
    capture.recordAfter(local, await afterOf(local))
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    // The local Turn's copy is gone as well, so the span is not restorable for
    // two independent reasons.
    const side = stored.entries[0]?.side
    assert.equal(side?.kind, 'file')
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    await rm(join(config.root, 'objects', side.digest), { force: true })
    await seedEmptyTurn(root, 2)

    const { commands, session, loop } = harness(root, twoTurnLog())
    const from = session.events.length
    const strict = await runRedo(commands, loop.agent, `${String(FIRST_USER)} files`)

    assert.equal(strict.kind, 'error')
    assert.match(strict.text ?? '', /snapshot copy missing/)
    assert.match(strict.text ?? '', /another execution host/)
    assert.deepEqual(session.events.slice(from), [])
    assert.equal(await readFile(local, 'utf8'), 'local after')

    const loose = await runRedo(commands, loop.agent, `${String(FIRST_USER)} restore`)
    assert.equal(loose.kind, 'success', loose.text)
    assert.deepEqual(parseRestoreSummary(loose.text), { restored: 0, removed: 0, skipped: 2 })
    assert.equal(await readFile(local, 'utf8'), 'local after')
  } finally {
    await settleThenRemove(root)
  }
})

// ---------------------------------------------------------------------------
// R1: the command settles on its own turn, and a cancelled pass keeps its report
// ---------------------------------------------------------------------------

test('a turn that opens right after the retraction does not hold the command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-settle-'))
  try {
    const file = join(root, 'code.js')
    await seedTurn({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 1, [
      { path: file, before: 'original', after: 'written by turn 1' },
    ])
    await seedEmptyTurn(root, 2)
    // `whenIdle()` never resolves: a command that waits for global idleness
    // instead of its own turn would hang here forever.
    const { commands, dispatch, session, loop } = harness(root, twoTurnLog(), {
      manual: true,
      stallWhenIdle: true,
    })

    const pending = runRedo(commands, loop.agent, String(FIRST_USER))
    await waitFor(() => loop.agent.inbox.nextTurn.length === 1)
    await loop.runTurn()
    // Another turn opens before the driver retires, which is exactly what a user
    // typing their next message does. The command must not adopt that turn's end.
    for (const handler of dispatch.handlers.get('session/event') ?? []) {
      await (handler as unknown as (target: unknown, event: unknown) => Promise<void> | void)(
        session,
        { type: 'turn/start', data: { turn: 3 } },
      )
    }

    const raced = await Promise.race([
      pending.then(result => result.kind),
      new Promise(resolve => setTimeout(() => resolve('waiting'), 250)),
    ])
    assert.notEqual(raced, 'waiting', 'the command settled on its own turn, not on the next one')
  } finally {
    await settleThenRemove(root)
  }
})
