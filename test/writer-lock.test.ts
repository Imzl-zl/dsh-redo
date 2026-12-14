/**
 * One store, one writer: the cross-process safety net.
 *
 * The in-process store lock is invisible to another Host sharing the same
 * `$DSH_HOME`, so a second process could sweep copies the first one is still
 * writing. These tests pin the rules that make the second process harmless:
 *
 * - exclusive creation decides ownership, and a loser is a **reader**, not a
 *   hopeful writer;
 * - a process that cannot prove exclusivity (permissions, unsupported
 *   filesystem) is a reader too — fail closed, never "probably fine";
 * - release only removes its own token, and a crashed lock is only reclaimed by
 *   an operator who confirms the owner is gone;
 * - a reader writes no index at all, so a Turn it could not capture reads as
 *   unprovable instead of certified.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { whenRecorded } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'
import {
  acquireWriterLock, inspectWriterLock, parseWriterLock, releaseWriterLock, unlockVerdict, unlockWriterLock,
  writerLockPath, WRITER_LOCK_FILE,
} from '../src/writer-lock.ts'
import { createFakeContext, createLoop, runRedo, StubSession, type LoopOptions } from './support/fake-loop.ts'

/** A throwaway store root. */
async function store(): Promise<{ config: StoreConfig, cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-writer-'))
  return {
    config: { root: join(root, 'store'), maxBytes: 1024 * 1024 },
    cleanup: async () => { await rm(root, { recursive: true, force: true }) },
  }
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

test('exclusive creation decides ownership, and the loser learns who holds it', async () => {
  const f = await store()
  try {
    const first = acquireWriterLock(f.config)
    assert.equal(first.kind, 'owner')
    if (first.kind !== 'owner') assert.fail('the first acquisition must win')

    const second = acquireWriterLock(f.config)
    assert.equal(second.kind, 'held', 'a second process is a reader, not a writer')
    if (second.kind !== 'held') assert.fail('expected the lock to be reported as held')
    assert.equal(second.owner?.token, first.lock.token)
    assert.equal(second.owner?.pid, process.pid, 'the owner identifies itself')
    assert.match(second.detail, /held by pid/u)

    const written = parseWriterLock(await readFile(writerLockPath(f.config), 'utf8'))
    assert.equal(written?.token, first.lock.token, 'the lock file names its owner')
  } finally {
    await f.cleanup()
  }
})

test('release removes only its own token, and a stale token cannot delete a live lock', async () => {
  const f = await store()
  try {
    const held = acquireWriterLock(f.config)
    if (held.kind !== 'owner') assert.fail('expected ownership')

    assert.equal(releaseWriterLock(f.config, 'not-this-token'), false)
    assert.equal(inspectWriterLock(f.config) === null, false, 'somebody else’s lock is never removed')

    assert.equal(releaseWriterLock(f.config, held.lock.token), true)
    assert.equal(inspectWriterLock(f.config), null, 'the owner can release its own lock')

    const again = acquireWriterLock(f.config)
    assert.equal(again.kind, 'owner', 'the store is writable again after a clean release')
  } finally {
    await f.cleanup()
  }
})

test('a store whose lock cannot be created is read-only rather than racy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-writer-blocked-'))
  try {
    // A file where the store directory should be: `mkdir` fails with ENOTDIR, so
    // exclusivity cannot be proven and mutation must be refused.
    const notADirectory = join(root, 'store')
    await writeFile(notADirectory, 'this is not a directory')
    const outcome = acquireWriterLock({ root: notADirectory, maxBytes: 1024 })
    assert.equal(outcome.kind, 'unavailable')
    assert.match(outcome.kind === 'unavailable' ? outcome.detail : '', /cannot create/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unreadable lock is reported as such, not as a free store', async () => {
  const f = await store()
  try {
    await mkdir(f.config.root, { recursive: true })
    await writeFile(join(f.config.root, WRITER_LOCK_FILE), '{not json')
    assert.equal(inspectWriterLock(f.config), 'unreadable')
    const outcome = acquireWriterLock(f.config)
    assert.equal(outcome.kind, 'held', 'an unreadable lock still blocks ownership')
    assert.equal(outcome.kind === 'held' ? outcome.owner : 'x', undefined)
  } finally {
    await f.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Maintenance unlock: a human confirms, the code never guesses
// ---------------------------------------------------------------------------

/** Write a lock record by hand, as a crashed or foreign host would leave it. */
async function forgeLock(config: StoreConfig, record: {
  readonly token: string
  readonly pid: number
  readonly host: string
}): Promise<void> {
  await mkdir(config.root, { recursive: true })
  await writeFile(writerLockPath(config), JSON.stringify({
    version: 1, token: record.token, pid: record.pid, host: record.host, startedAt: new Date(0).toISOString(),
  }))
}

test('the maintenance verdict refuses every case it cannot prove', async () => {
  const f = await store()
  try {
    assert.equal(unlockVerdict(f.config, 'any', () => false).kind, 'free', 'no lock is nothing to unlock')

    await forgeLock(f.config, { token: 'a', pid: 111, host: 'elsewhere' })
    const foreign = unlockVerdict(f.config, 'a', () => false)
    assert.equal(foreign.kind, 'refused')
    assert.match(foreign.kind === 'refused' ? foreign.reason : '', /runs on elsewhere/u)

    await forgeLock(f.config, { token: 'a', pid: 111, host: hostname() })
    assert.equal(unlockVerdict(f.config, 'wrong-token', () => false).kind, 'refused')
    const live = unlockVerdict(f.config, 'a', () => true)
    assert.equal(live.kind, 'refused')
    assert.match(live.kind === 'refused' ? live.reason : '', /still running/u, 'a live owner is never overridden')

    // Same host, token matches, pid gone: the one case a human may remove.
    const dead = unlockWriterLock(f.config, 'a', () => false)
    assert.equal(dead.kind, 'removable')
    assert.equal(dead.kind === 'removable' ? dead.path : '', writerLockPath(f.config))
    assert.equal(inspectWriterLock(f.config), null)
  } finally {
    await f.cleanup()
  }
})

// ---------------------------------------------------------------------------
// The plugin: a reader keeps its hands off the store
// ---------------------------------------------------------------------------

/** A two-turn log: one answered turn for the human, one closed retraction turn. */
function twoTurnLog(): { seq: number, type: string, data: unknown, surfaceOp?: unknown }[] {
  let seq = 0
  const events: { seq: number, type: string, data: unknown, surfaceOp?: unknown }[] = []
  const push = (type: string, data: unknown, surfaceOp?: unknown): void => {
    events.push({ type, seq: seq++, data, ...surfaceOp === undefined ? {} : { surfaceOp } })
  }
  // Surface node 0 is the session head, as in a real log: without it the human
  // message would be node 0 and every rewind of it would be refused as "head".
  push('system/message', {
    turn: 0,
    step: 0,
    message: { id: 'sys-1', role: 'system', source: { kind: 'system-prompt' }, content: [] },
  }, 'append')
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('user/message', {
    turn: 1,
    step: 1,
    id: 'msg-1',
    role: 'user',
    content: [{ type: 'text', text: 'first question' }],
    source: { kind: 'user', rpcId: 'first-rpc' },
  }, 'append')
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'answer' }] },
  }, 'append')
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return events
}

/** Apply the plugin over one root and drive its own loop. */
function instance(root: string, options: LoopOptions = {}) {
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(root, ...segments)],
    ['fs', { processPath: (target: { path?: string }) => target.path }],
  ])
  const { context, dispatch, commands } = createFakeContext(services)
  apply(context as unknown as Context)
  const session = new StubSession('session-writer', twoTurnLog())
  const loop = createLoop(session, dispatch, { lastTurn: 1, ...options })
  return { context, dispatch, commands, session, loop }
}

/** List the Turn indexes one store holds. */
async function indexFiles(config: StoreConfig): Promise<string[]> {
  try {
    return await readdir(join(config.root, 'index', encodeURIComponent('session-writer')))
  } catch {
    return []
  }
}

test('a second Host over the same store refuses file restores and records nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-writer-two-'))
  try {
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const owner = instance(root)
    const reader = instance(root)

    const lock = inspectWriterLock(config)
    assert.equal(lock === null, false, 'the first instance owns the store')
    assert.equal(lock === 'unreadable' ? undefined : lock?.pid, process.pid)

    // The reader still answers conversation-only actions; it must not pretend to
    // have file snapshots.
    // Read the human message's seq out of the fixture rather than hardcoding it.
    const userSeq = reader.session.events.find(event => event.type === 'user/message')?.seq
    assert.equal(typeof userSeq, 'number')
    const refusal = await runRedo(reader.commands, reader.loop.agent, `${String(userSeq)} files`)
    assert.equal(refusal.kind, 'error', refusal.text)
    assert.match(refusal.text ?? '', /another Host process|read-only/u)

    // A Turn that closes in the reader writes no index at all: a record would
    // certify a Turn whose captures it could not take.
    for (const handler of reader.dispatch.handlers.get('session/event') ?? []) {
      const notify = handler as unknown as (target: unknown, event: unknown) => Promise<void> | void
      await notify(reader.session, { type: 'turn/start', data: { turn: 2 } })
      await notify(reader.session, { type: 'turn/end', data: { turn: 2 } })
    }
    await whenRecorded('session-writer')
    assert.deepEqual(await indexFiles(config), [], 'the reader publishes nothing')

    // The owner is unaffected.
    assert.equal(owner.commands.has('redo'), true)
    assert.equal((await readdir(join(root, 'redo', 'snapshots'))).includes(WRITER_LOCK_FILE), true)
  } finally {
    await whenRecorded('session-writer')
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// The maintenance script: same rules, with a human in the loop
// ---------------------------------------------------------------------------

const run = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/store-writer.mjs', import.meta.url))

/** Run the maintenance script and capture its exit code without throwing. */
async function scriptRun(args: readonly string[]): Promise<{ readonly code: number, readonly out: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], { encoding: 'utf8' })
    return { code: 0, out: `${stdout}${stderr}` }
  } catch (error: unknown) {
    const failure = error as { code?: number, stdout?: string, stderr?: string }
    return { code: typeof failure.code === 'number' ? failure.code : 1, out: `${failure.stdout ?? ''}${failure.stderr ?? ''}` }
  }
}

test('the maintenance script prints the exact lock and removes it only for a dead owner', async () => {
  const f = await store()
  const token = 'crashed-host-token'
  try {
    await forgeLock(f.config, { token, pid: process.pid, host: hostname() })

    const status = await scriptRun(['status', '--root', f.config.root])
    assert.equal(status.code, 0, status.out)
    assert.match(status.out, /state:\s+held/u)
    assert.match(status.out, new RegExp(token, 'u'), 'the token a human needs is printed')
    assert.equal(status.out.includes(writerLockPath(f.config)), true, 'and so is the exact lock path')

    // The owner is this very process: it is alive, so the script must refuse.
    const live = await scriptRun(['unlock', '--root', f.config.root, '--token', token, '--yes'])
    assert.equal(live.code, 1)
    assert.match(live.out, /still running/u)
    assert.equal(inspectWriterLock(f.config) === null, false, 'a live owner keeps its lock')

    // A pid nobody owns models the crashed Host.
    await forgeLock(f.config, { token, pid: 2_147_483_600, host: hostname() })
    const dead = await scriptRun(['unlock', '--root', f.config.root, '--token', token, '--yes'])
    assert.equal(dead.code, 0, dead.out)
    assert.match(dead.out, /removed:/u)
    assert.equal(inspectWriterLock(f.config), null)
  } finally {
    await f.cleanup()
  }
})
