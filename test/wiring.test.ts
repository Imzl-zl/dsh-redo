/**
 * Wiring net for the snapshot recorder.
 *
 * The unit tests in `snapshot.test.ts` prove the store and the restore behave;
 * they cannot prove the *host* uses them correctly. Three things there are
 * invisible when they work and silently fatal when they do not:
 *
 * - the `fs/*-intent` listeners must be registered `prepend`, because the
 *   shipped `fs-observation-policy` takes the same single decision slot and
 *   never calls `next()`;
 * - the listener must **await** the capture, because the tool writes after the
 *   waterfall settles — a capture that only started races the write and stores
 *   the *new* bytes, turning every restore into a no-op;
 * - the capture must be bound to the Turn that is open when the write happens.
 */

import assert from 'node:assert/strict'
import fsp, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { readSnapshotRange, readTurnSnapshot } from '../src/record.ts'
import { restoreSnapshot } from '../src/restore.ts'
import { readCopy, type StoreConfig } from '../src/snapshot.ts'

/** One listener as the fake context keeps it. */
interface Listener {
  readonly handler: (target: unknown, actor: unknown, next: () => Promise<unknown>) => Promise<unknown>
  readonly options: { readonly prepend?: boolean } | undefined
}

/** Minimal stand-in for the Cordis context this plugin uses. */
function fakeCtx(home: string, fs: { processPath(target: unknown): string; stat?(target: unknown): Promise<unknown> }) {
  const listeners = new Map<string, Listener[]>()
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(home, ...segments)],
    ['fs', fs],
  ])
  /** Everything the plugin warned about, so a failure can assert it was reported. */
  const warnings: string[] = []
  const ctx = {
    listeners,
    warnings,
    logger: { warn(message: string) { warnings.push(message) }, info() {} },
    on(event: string, handler: Listener['handler'], options?: Listener['options']) {
      const list = listeners.get(event) ?? []
      list.push({ handler, options })
      listeners.set(event, list)
      return () => {}
    },
    effect(factory: () => (() => void) | void) { factory() },
    get(name: string) { return services.get(name) },
    commands: {
      register() { return () => {} },
    },
  }
  return ctx
}

/** A session surface stub: the recorder only reads `id` and `snapshotEvents`. */
function fakeSession(id = 'session-wiring') {
  return { id, snapshotEvents: () => [] as readonly unknown[] }
}

test('the intent and tool-execute listeners are registered ahead of shipped policies', () => {
  const ctx = fakeCtx(tmpdir(), { processPath: (target) => String(target) })
  apply(ctx as unknown as Context)
  for (const event of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent', 'tools/execute']) {
    const list = ctx.listeners.get(event)
    assert.ok(list !== undefined && list.length > 0, `${event} has no listener`)
    // Without `prepend`, `fs-observation-policy` takes the single decision slot
    // first and this listener never runs at all; for `tools/execute`, prepend
    // ensures execution binding runs ahead of around-dispatch wrappers.
    assert.equal(list[0]?.options?.prepend, true, `${event} must be prepended`)
  }
  assert.equal(
    ctx.listeners.get('tools/pre-execute')?.length ?? 0,
    0,
    'execution tracking belongs on tools/execute, not tools/pre-execute',
  )
})

/**
 * Dispatch one `tools/execute` waterfall step, the way the tool pipeline does
 * after approval. The body runs inside `next()`, so anything the tool does —
 * writing the file, emitting `fs/observed` — happens while the wrapper is
 * still waiting on it.
 */
async function fireToolExecute(
  ctx: ReturnType<typeof fakeCtx>,
  execution: unknown,
  body: () => Promise<unknown> = async () => ({ isError: false, value: null, content: [] }),
): Promise<unknown> {
  const list = ctx.listeners.get('tools/execute') ?? []
  const call = async (index: number): Promise<unknown> => (index < list.length
    ? await (list[index]?.handler as unknown as (
        payload: unknown, next: () => Promise<unknown>,
      ) => Promise<unknown>)(execution, () => call(index + 1))
    : await body())
  return await call(0)
}

/**
 * Dispatch one positional event (`fs/observed`, `fs/write-intent`, …) to every
 * listener, the way Cordis emit/waterfall hands the arguments over.
 */
async function emitEvent(ctx: ReturnType<typeof fakeCtx>, event: string, ...args: readonly unknown[]): Promise<void> {
  for (const { handler } of ctx.listeners.get(event) ?? []) {
    const next = async (): Promise<unknown> => undefined
    await (handler as unknown as (...params: unknown[]) => Promise<unknown>)(...args, next)
  }
}

/**
 * Open one Turn for `agent` and bind one tool execution to it, the way the loop
 * and the tool pipeline do once the call is allowed and dispatched.
 * @param ctx - the plugin's fake context.
 * @param agent - agent the Turn belongs to.
 * @param turn - Turn number to open.
 * @param host - execution host the call is bound to, if any.
 * @returns the execution object the intents receive as their actor.
 */
async function openTurnWithExecution(
  ctx: ReturnType<typeof fakeCtx>,
  agent: { session: ReturnType<typeof fakeSession> },
  turn: number,
  host?: { readonly id: string },
  name = 'write',
): Promise<{ readonly agent: unknown, readonly name: string, readonly host?: { readonly id: string } }> {
  // The loop appends `turn/start` before the step is admitted; the recorder
  // reads that boundary to know which Turn a write belongs to.
  await fireSessionEvent(ctx, agent.session, { type: 'turn/start', data: { turn } })
  for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
    await (handler.handler as unknown as (
      payload: unknown, next: () => Promise<void>,
    ) => Promise<unknown>)({ agent, messages: [], turn, step: 1 }, async () => {})
  }
  const execution = { agent, name, ...host === undefined ? {} : { host } }
  await fireToolExecute(ctx, execution)
  return execution
}

test('a write on another execution host is refused, never read through the local fs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-host-'))
  try {
    // A same-named local file makes the failure mode visible: if the plugin let
    // the local `fs` name the remote target, it would snapshot *this* file and
    // a restore would overwrite it with the remote host's history.
    const local = join(root, 'shared.txt')
    await writeFile(local, 'local bytes that must never be captured')
    let named = 0
    const ctx = fakeCtx(root, {
      processPath: () => {
        named += 1
        return local
      },
    })
    apply(ctx as unknown as Context)
    const agent = { session: fakeSession() }
    const execution = await openTurnWithExecution(ctx, agent, 2, { id: 'build-host' })

    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler(
        { targetKey: 'build-host\u0000/srv/app/shared.txt', displayPath: '/srv/app/shared.txt' },
        execution,
        async () => undefined,
      )
    }
    for (const handler of ctx.listeners.get('session/event') ?? []) {
      await (handler.handler as unknown as (
        session: unknown, event: unknown, next: () => Promise<void>,
      ) => Promise<void>)(agent.session, { type: 'turn/end', data: { turn: 2 } }, async () => {})
    }

    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    let stored = await readTurnSnapshot(config, 'session-wiring', 2)
    for (let attempt = 0; stored === undefined && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      stored = await readTurnSnapshot(config, 'session-wiring', 2)
    }
    assert.ok(stored !== undefined, 'the refusal must be durable, not look like a Turn that changed nothing')
    assert.equal(named, 0, 'the local fs must not be asked to name a non-local target')
    assert.deepEqual(stored.entries, [])
    assert.deepEqual(stored.unrestorable, [{ path: '/srv/app/shared.txt', reason: 'exec-host' }])

    // The restore reports the refusal and writes nothing: no local file is
    // touched, so the span cannot pass as a complete restore.
    const report = await restoreSnapshot(stored, { config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.removed, [])
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [
      ['/srv/app/shared.txt', 'exec-host'],
    ])
    assert.equal(await readFile(local, 'utf8'), 'local bytes that must never be captured')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a write intent waits for the capture, so the bytes stored are the old ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-wire-'))
  try {
    const file = join(root, 'target.txt')
    await writeFile(file, 'before the turn')
    // The local fs answers `stat` with the provider's opaque version token; the
    // tool body reports the new token through `fs/observed` after writing.
    let version = 'v1'
    const ctx = fakeCtx(root, {
      processPath: () => file,
      stat: async () => ({ version, type: 'file', size: 0 }),
    })
    apply(ctx as unknown as Context)

    const agent = { session: fakeSession() }
    // Open Turn 2 the way the loop does, then let a tool write through the hook.
    // `turn/start`, `agent/pre-step` and `tools/pre-execute` are ordinary events:
    // payload, then `next`. Only the `fs/*-intent` waterfalls carry a target
    // argument first.
    await fireSessionEvent(ctx, agent.session, { type: 'turn/start', data: { turn: 2 } })
    for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)({ agent, messages: [], turn: 2, step: 1 }, async () => {})
    }
    // Bind the execution to its agent, as the real pipeline does. The tool body
    // runs inside `next()`: it resolves the intent, writes, and reports the
    // post-write version, in the order the shipped file tools use.
    const execution = { agent, name: 'write' }
    const target = { targetKey: 'k', displayPath: file }
    await fireToolExecute(ctx, execution, async () => {
      for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
        await handler(target, execution, async () => undefined)
      }
      // The tool writes only after the waterfall settles; the capture must
      // already hold the previous bytes by then.
      await writeFile(file, 'after the turn')
      version = 'v2'
      await emitEvent(ctx, 'fs/observed', target, { kind: 'present', version }, execution)
      return { isError: false, value: null, content: [] }
    })

    for (const handler of ctx.listeners.get('session/event') ?? []) {
      handler.handler as unknown as (session: unknown, event: unknown) => void
      await (handler.handler as unknown as (
        session: unknown, event: unknown, next: () => Promise<void>,
      ) => Promise<void>)(agent.session, { type: 'turn/end', data: { turn: 2 } }, async () => {})
    }

    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    // Closing is asynchronous on purpose: `turn/end` must not block the log on
    // disk I/O. Poll briefly, as the restore command does by reading later.
    let stored = await readTurnSnapshot(config, 'session-wiring', 2)
    for (let attempt = 0; stored === undefined && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      stored = await readTurnSnapshot(config, 'session-wiring', 2)
    }
    assert.ok(stored !== undefined, 'the turn recorded no snapshot')
    assert.equal(stored.entries.length, 1)
    assert.equal(stored.entries[0]?.path, file)
    assert.equal(stored.entries[0]?.after?.kind, 'file', 'the post-write state was proven')

    // The decisive check: restoring puts the *old* bytes back, which only holds
    // if the capture finished before the tool's write.
    const report = await restoreSnapshot(stored, { config })
    assert.deepEqual(report.restored, [file])
    assert.equal(await readFile(file, 'utf8'), 'before the turn')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R4: only a Turn this plugin watched may claim it changed nothing
// ---------------------------------------------------------------------------

test('a Turn the plugin never observed is recorded as unknown, not as unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-unobserved-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-unobserved')
    // The Turn starts and ends without passing this plugin's `agent/pre-step`
    // (another listener may have entered the step without calling `next()`).
    await fireSessionEvent(ctx, session, { type: 'turn/start', data: { turn: 4 } })
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 4 } })

    let stored = await readTurnSnapshot(config, 'session-unobserved', 4)
    for (let attempt = 0; stored === undefined && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      stored = await readTurnSnapshot(config, 'session-unobserved', 4)
    }
    assert.ok(stored !== undefined, 'every closed Turn writes a record')
    assert.equal(stored.coverage?.observedFromStart, false, 'an unobserved Turn must not be certified as unchanged')
    const range = await readSnapshotRange(config, 'session-unobserved', 4, 4)
    assert.equal(range.integrity.kind, 'unknown', 'a strict restore must refuse this span')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a Turn the plugin watched and that ran no tool still proves it changed nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-observed-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-observed')
    await fireSessionEvent(ctx, session, { type: 'turn/start', data: { turn: 6 } })
    for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)({ agent: { session }, messages: [], turn: 6, step: 1 }, async () => {})
    }
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 6 } })

    let stored = await readTurnSnapshot(config, 'session-observed', 6)
    for (let attempt = 0; stored === undefined && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      stored = await readTurnSnapshot(config, 'session-observed', 6)
    }
    assert.ok(stored !== undefined)
    assert.equal(stored.coverage?.observedFromStart, true, 'a watched Turn is provable')
    assert.deepEqual(stored.coverage?.opaqueTools, [], 'and no tool could hide a write')
    const range = await readSnapshotRange(config, 'session-observed', 6, 6)
    assert.equal(range.integrity.kind, 'complete')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a write that arrives after its Turn closed downgrades that record to unknown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-late-write-'))
  try {
    const file = join(root, 'late.txt')
    await writeFile(file, 'late bytes')
    const ctx = fakeCtx(root, { processPath: () => file })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-late')
    const agent = { session }
    // The Turn is watched and runs no tool, so its record is provable.
    await fireSessionEvent(ctx, session, { type: 'turn/start', data: { turn: 7 } })
    for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)({ agent, messages: [], turn: 7, step: 1 }, async () => {})
    }
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 7 } })

    let stored = await readTurnSnapshot(config, 'session-late', 7)
    for (let attempt = 0; stored === undefined && attempt < 100; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
      stored = await readTurnSnapshot(config, 'session-late', 7)
    }
    assert.equal(stored?.coverage?.lateWrites, false, 'the watched Turn first records a provable state')

    // A tool that finishes after its Turn closed: the execution is bound now,
    // and its write lands when no Turn is open. No capture can describe it, so
    // the record must stop claiming the Turn changed nothing.
    const execution = { agent }
    await fireToolExecute(ctx, execution)
    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler({ targetKey: 'k', displayPath: file }, execution, async () => undefined)
    }
    await waitFor(async () => {
      const current = await readTurnSnapshot(config, 'session-late', 7)
      return current?.coverage?.lateWrites === true
    })
    const range = await readSnapshotRange(config, 'session-late', 7, 7)
    assert.equal(range.integrity.kind, 'unknown', 'a late write makes the span unprovable')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R5: a capture's copies are protected from turn/end until its index is on disk
// ---------------------------------------------------------------------------

/** Start one fs intent without awaiting its capture, so a test can stage a close. */
function startWriteIntent(
  ctx: ReturnType<typeof fakeCtx>,
  target: { readonly targetKey: string, readonly displayPath: string },
  execution: { readonly agent: unknown },
): { readonly pending: Promise<unknown> } {
  const [listener] = ctx.listeners.get('fs/write-intent') ?? []
  if (listener === undefined) throw new Error('the plugin registered no fs/write-intent listener')
  return { pending: listener.handler(target, execution, async () => undefined) }
}

/** Fire one `session/event` notification, the way the loop does. */
async function fireSessionEvent(
  ctx: ReturnType<typeof fakeCtx>,
  session: { readonly id: string, readonly snapshotEvents: () => readonly unknown[] },
  event: unknown,
): Promise<void> {
  for (const { handler } of ctx.listeners.get('session/event') ?? []) {
    await (handler as unknown as (session: unknown, event: unknown) => Promise<void> | void)(session, event)
  }
}

/** Wait until an async condition holds. */
async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('the condition never held')
}

/** List the object files currently in the store. */
async function objectFiles(config: StoreConfig): Promise<string[]> {
  try {
    return await fsp.readdir(join(config.root, 'objects'))
  } catch {
    return []
  }
}

test('a closing capture is protected until its index is published', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-closing-'))
  const ctx = fakeCtx(root, {
    processPath: (target) => {
      const record = target as { displayPath?: unknown }
      return typeof record.displayPath === 'string' ? record.displayPath : String(target)
    },
  })
  apply(ctx as unknown as Context)
  const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
  const file = join(root, 'a.txt')
  await writeFile(file, 'A bytes')
  const sessionA = fakeSession('session-a')
  const agentA = { session: sessionA }
  const execution = await openTurnWithExecution(ctx, agentA, 5)

  // The object bytes reach the disk, then the write promise waits: this is the
  // window in which the capture has left the open set but no index names it.
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const originalWrite = fsp.writeFile
  const objectsRoot = join(config.root, 'objects')
  const mock = t.mock.method(fsp, 'writeFile', async (
    path: Parameters<typeof originalWrite>[0],
    data: Parameters<typeof originalWrite>[1],
    options?: Parameters<typeof originalWrite>[2],
  ): Promise<void> => {
    const delayed = typeof path === 'string' && path.startsWith(objectsRoot)
    await originalWrite(path, data, options)
    if (delayed) await gate
  })
  syncBuiltinESMExports()
  try {
    const intent = startWriteIntent(ctx, { targetKey: 'k', displayPath: file }, execution)
    await waitFor(async () => (await objectFiles(config)).length === 1)

    // Turn A ends while its capture is still in flight; another Session's Turn
    // then ends and runs the sweep that used to collect the unprotected copy.
    await fireSessionEvent(ctx, sessionA, { type: 'turn/end', data: { turn: 5 } })
    await fireSessionEvent(ctx, fakeSession('session-b'), { type: 'turn/end', data: { turn: 1 } })

    release()
    await intent.pending
    // A final sweep with an empty live set proves the copy is now protected by
    // the published index rather than by the in-memory closing set.
    const { sweepRetention } = await import('../src/record.ts')
    await sweepRetention(config, { keepTurns: 100, keepDays: 3650 }, Date.now(), () => new Set())

    const stored = await readTurnSnapshot(config, 'session-a', 5)
    assert.ok(stored !== undefined, 'the closing capture published its index')
    const side = stored.entries[0]?.side
    assert.equal(side?.kind, 'file')
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    assert.equal((await readCopy(side, config)).toString(), 'A bytes')
  } finally {
    release()
    mock.mock.restore()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed close releases protection and reports the failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-close-fail-'))
  try {
    const ctx = fakeCtx(root, {
      processPath: (target) => {
        const record = target as { displayPath?: unknown }
        return typeof record.displayPath === 'string' ? record.displayPath : String(target)
      },
    })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const file = join(root, 'a.txt')
    await writeFile(file, 'A bytes')
    const sessionA = fakeSession('session-a')
    const agentA = { session: sessionA }
    const execution = await openTurnWithExecution(ctx, agentA, 5)
    const intent = startWriteIntent(ctx, { targetKey: 'k', displayPath: file }, execution)
    await intent.pending
    const [digest] = await objectFiles(config)
    assert.ok(digest !== undefined)

    // A directory at the index path makes the index write fail.
    await mkdir(join(config.root, 'index', encodeURIComponent('session-a'), '5.json'), { recursive: true })
    await fireSessionEvent(ctx, sessionA, { type: 'turn/end', data: { turn: 5 } })
    await waitFor(async () => ctx.warnings.some(message => message.includes('cannot store the snapshot')))

    // The failed capture must not stay protected: once the broken index is gone
    // (nothing here can read what it did or did not reference), the next sweep
    // collects the copy. A sweep that ran *with* the broken index present is
    // refused instead — that is the corrupt-index guard, pinned in
    // `retention.test.ts`.
    await rm(join(config.root, 'index', encodeURIComponent('session-a')), { recursive: true, force: true })
    await fireSessionEvent(ctx, fakeSession('session-b'), { type: 'turn/end', data: { turn: 1 } })
    await waitFor(async () => (await objectFiles(config)).length === 0)
  } finally {
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R4: what a Turn's tools were allowed to change
// ---------------------------------------------------------------------------

test('a Turn that also ran a tool with no fs activity is unknown, and names that tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-opaque-'))
  try {
    const file = join(root, 'written.txt')
    await writeFile(file, 'before')
    const ctx = fakeCtx(root, { processPath: () => file })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-opaque')
    const agent = { session }

    // A `write` execution captures a file...
    const writer = await openTurnWithExecution(ctx, agent, 3, undefined, 'write')
    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler({ targetKey: 'k', displayPath: file }, writer, async () => undefined)
    }
    // ...and a shell command runs in the same Turn, touching nothing this plugin
    // can see. Its writes would be invisible, so the Turn's record cannot claim
    // the workspace was left alone.
    await fireToolExecute(ctx, { agent, name: 'pwsh' })
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 3 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-opaque', 3)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-opaque', 3)
    assert.deepEqual(stored?.coverage?.opaqueTools, ['pwsh'])
    assert.equal(stored.entries.length, 1, 'the local write was still captured')
    const range = await readSnapshotRange(config, 'session-opaque', 3, 3)
    assert.equal(range.integrity.kind, 'unknown')
    assert.match(range.integrity.kind === 'unknown' ? range.integrity.detail : '', /ran pwsh/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('incidental reads and captured writes cannot certify an unknown execution or a failed path lookup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-mixed-'))
  try {
    const file = join(root, 'captured.txt')
    await writeFile(file, 'before')
    const ctx = fakeCtx(root, { processPath(target) {
      if ((target as { targetKey: string }).targetKey === 'unresolved') throw new Error('no local path')
      return file
    } })
    apply(ctx as unknown as Context)
    const session = fakeSession('session-mixed')
    const agent = { session }
    const shell = await openTurnWithExecution(ctx, agent, 1, undefined, 'pwsh')
    const target = { targetKey: 'known', displayPath: file }
    for (const { handler } of ctx.listeners.get('fs/observed') ?? []) {
      Reflect.apply(handler, undefined, [target, { kind: 'absent' }, shell])
    }
    const custom = { agent, name: 'custom_mcp_tool' }
    const editor = { agent, name: 'apply_patch' }
    await fireToolExecute(ctx, custom)
    await fireToolExecute(ctx, editor)
    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler(target, custom, async () => undefined)
      await handler({ targetKey: 'unresolved', displayPath: 'missing' }, editor, async () => undefined)
      await handler(target, editor, async () => undefined)
    }
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })
    const config = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 }
    await waitFor(async () => (await readTurnSnapshot(config, session.id, 1)) !== undefined)
    const range = await readSnapshotRange(config, session.id, 1, 1)
    assert.equal(range.snapshots[0]?.entries[0]?.path, file)
    assert.deepEqual(range.opaqueTools, ['pwsh', 'custom_mcp_tool', 'apply_patch'])
    assert.equal(range.integrity.kind, 'unknown')
    assert.ok(ctx.warnings.some(message => message.includes('no local path')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a tool that only read through ctx.fs is not an invisible-write risk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-observed-tool-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-reader')
    const agent = { session }
    const execution = await openTurnWithExecution(ctx, agent, 4, undefined, 'read')
    // The read tool observed a file through the service; it wrote nothing, and it
    // cannot have written anything without an intent this plugin sees. The
    // execution object is the same one the pipeline bound, or the plugin has no
    // way to attribute the observation — which is the whole point of the lookup.
    for (const { handler } of ctx.listeners.get('fs/observed') ?? []) {
      // `fs/observed` is an emit, not a waterfall: target, observation, actor.
      const observer = handler as unknown as (target: unknown, observation: unknown, actor: unknown) => void
      await observer(
        { targetKey: 'k', displayPath: join(root, 'seen.txt') },
        { kind: 'absent' },
        execution,
      )
    }
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 4 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-reader', 4)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-reader', 4)
    assert.deepEqual(stored?.coverage?.opaqueTools, [], 'a read-only fs tool is not opaque')
    assert.equal((await readSnapshotRange(config, 'session-reader', 4, 4)).integrity.kind, 'complete')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a late write during the index write still downgrades the record', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-publish-race-'))
  const file = join(root, 'racing.txt')
  await writeFile(file, 'before')
  const ctx = fakeCtx(root, { processPath: () => file })
  apply(ctx as unknown as Context)
  const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
  const session = fakeSession('session-race')
  const agent = { session }
  const execution = await openTurnWithExecution(ctx, agent, 5)

  // Hold the object write open so the Turn can close while its capture is still
  // in flight: this is the window in which a downgrade and a publish both want
  // to write the same index.
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const originalWrite = fsp.writeFile
  const objectsRoot = join(config.root, 'objects')
  const mock = t.mock.method(fsp, 'writeFile', async (
    path: Parameters<typeof originalWrite>[0],
    data: Parameters<typeof originalWrite>[1],
    options?: Parameters<typeof originalWrite>[2],
  ): Promise<void> => {
    const delayed = typeof path === 'string' && path.startsWith(objectsRoot)
    await originalWrite(path, data, options)
    if (delayed) await gate
  })
  syncBuiltinESMExports()
  try {
    const intent = startWriteIntent(ctx, { targetKey: 'k', displayPath: file }, execution)
    await waitFor(async () => (await objectFiles(config)).length === 1)
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 5 } })

    // The same execution writes again after its Turn closed. The downgrade is
    // queued behind the publish, so it must win: the record says a write escaped.
    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler({ targetKey: 'k', displayPath: file }, execution, async () => undefined)
    }
    release()
    await intent.pending

    await waitFor(async () => {
      const current = await readTurnSnapshot(config, 'session-race', 5)
      return current?.coverage?.lateWrites === true
    })
    const stored = await readTurnSnapshot(config, 'session-race', 5)
    assert.equal(stored?.coverage?.observedFromStart, true, 'the record keeps what was watched')
    const range = await readSnapshotRange(config, 'session-race', 5, 5)
    assert.equal(range.integrity.kind, 'unknown', 'a write that escaped its Turn makes the span unprovable')
  } finally {
    release()
    mock.mock.restore()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// U1: execution-phase tracking (tools/execute) and explicit readOnlyTools
// ---------------------------------------------------------------------------

test('a tool denied or cancelled before dispatch does not pollute opaqueTools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-pre-denied-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-pre-denied')
    const agent = { session }

    await fireSessionEvent(ctx, session, { type: 'turn/start', data: { turn: 1 } })
    for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)({ agent, messages: [], turn: 1, step: 1 }, async () => {})
    }
    // `bash` hits `tools/pre-execute` and is denied/cancelled before dispatch,
    // so `tools/execute` never fires.
    for (const handler of ctx.listeners.get('tools/pre-execute') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<unknown>,
      ) => Promise<unknown>)({ agent, name: 'bash' }, async () => ({ kind: 'deny', reason: 'user refused' }))
    }
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-pre-denied', 1)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-pre-denied', 1)
    assert.deepEqual(stored?.coverage?.opaqueTools, [], 'a tool that never dispatched cannot have mutated disk')
    assert.equal((await readSnapshotRange(config, 'session-pre-denied', 1, 1)).integrity.kind, 'complete')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('built-in read-only search and failed read tools stay complete alone and beside edit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-readonly-'))
  try {
    const file = join(root, 'edited.txt')
    await writeFile(file, 'before edit')
    const ctx = fakeCtx(root, { processPath: () => file })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-readonly')
    const agent = { session }

    // Turn 1: pure search + failed read/read_image that emit no `fs/observed`.
    await openTurnWithExecution(ctx, agent, 1, undefined, 'glob')
    await fireToolExecute(ctx, { agent, name: 'grep' })
    await fireToolExecute(ctx, { agent, name: 'read' })
    await fireToolExecute(ctx, { agent, name: 'read_image' })
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })

    // Turn 2: grep + edit (mixed search & write).
    await openTurnWithExecution(ctx, agent, 2, undefined, 'grep')
    const editor = { agent, name: 'edit' }
    await fireToolExecute(ctx, editor)
    for (const { handler } of ctx.listeners.get('fs/edit-intent') ?? []) {
      await handler({ targetKey: 'k', displayPath: file }, editor, async () => undefined)
    }
    await writeFile(file, 'after edit')
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 2 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-readonly', 2)) !== undefined)
    const turn1 = await readTurnSnapshot(config, 'session-readonly', 1)
    const turn2 = await readTurnSnapshot(config, 'session-readonly', 2)
    assert.deepEqual(turn1?.coverage?.opaqueTools, [])
    assert.deepEqual(turn2?.coverage?.opaqueTools, [])
    assert.equal(turn2?.entries.length, 1)
    const range = await readSnapshotRange(config, 'session-readonly', 1, 2)
    assert.equal(range.integrity.kind, 'complete')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('bash, str_replace_editor without fs activity, and unknown tools stay fail-closed opaque', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-failclosed-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context)
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-failclosed')
    const agent = { session }

    await openTurnWithExecution(ctx, agent, 1, undefined, 'bash')
    await fireToolExecute(ctx, { agent, name: 'str_replace_editor' })
    await fireToolExecute(ctx, { agent, name: 'custom_mcp_tool' })
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-failclosed', 1)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-failclosed', 1)
    assert.deepEqual(stored?.coverage?.opaqueTools, ['bash', 'str_replace_editor', 'custom_mcp_tool'])
    assert.equal((await readSnapshotRange(config, 'session-failclosed', 1, 1)).integrity.kind, 'unknown')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an explicitly configured read-only name is exempt while an MCP tool stays opaque', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-tool-search-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context, { readOnlyTools: ['tool_search'] })
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-tool-search')
    const agent = { session }

    await openTurnWithExecution(ctx, agent, 1, undefined, 'tool_search')
    await fireToolExecute(ctx, { agent, name: 'mcp__netcatty__exec' })
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-tool-search', 1)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-tool-search', 1)
    assert.deepEqual(
      stored?.coverage?.opaqueTools,
      ['mcp__netcatty__exec'],
      'only the deferred tool that may change files is reported',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('config.readOnlyTools: [] disables name-based exemption so glob is opaque again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-no-exempt-'))
  try {
    const ctx = fakeCtx(root, { processPath: (target) => String(target) })
    apply(ctx as unknown as Context, { readOnlyTools: [] })
    const config: StoreConfig = { root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }
    const session = fakeSession('session-no-exempt')
    const agent = { session }

    await openTurnWithExecution(ctx, agent, 1, undefined, 'glob')
    await fireSessionEvent(ctx, session, { type: 'turn/end', data: { turn: 1 } })

    await waitFor(async () => (await readTurnSnapshot(config, 'session-no-exempt', 1)) !== undefined)
    const stored = await readTurnSnapshot(config, 'session-no-exempt', 1)
    assert.deepEqual(stored?.coverage?.opaqueTools, ['glob'])
    assert.equal((await readSnapshotRange(config, 'session-no-exempt', 1, 1)).integrity.kind, 'unknown')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
