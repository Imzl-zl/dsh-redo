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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { readTurnSnapshot } from '../src/record.ts'
import { restoreSnapshot } from '../src/restore.ts'
import type { StoreConfig } from '../src/snapshot.ts'

/** One listener as the fake context keeps it. */
interface Listener {
  readonly handler: (target: unknown, actor: unknown, next: () => Promise<unknown>) => Promise<unknown>
  readonly options: { readonly prepend?: boolean } | undefined
}

/** Minimal stand-in for the Cordis context this plugin uses. */
function fakeCtx(home: string, fs: { processPath(target: unknown): string }) {
  const listeners = new Map<string, Listener[]>()
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(home, ...segments)],
    ['fs', fs],
  ])
  const ctx = {
    listeners,
    logger: { warn() {} },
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
function fakeSession() {
  return { id: 'session-wiring', snapshotEvents: () => [] as readonly unknown[] }
}

test('the intent listeners are registered ahead of the shipped policy', () => {
  const ctx = fakeCtx(tmpdir(), { processPath: (target) => String(target) })
  apply(ctx as unknown as Context)
  for (const event of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
    const list = ctx.listeners.get(event)
    assert.ok(list !== undefined && list.length > 0, `${event} has no listener`)
    // Without `prepend`, `fs-observation-policy` takes the single decision slot
    // first and this listener never runs at all.
    assert.equal(list[0]?.options?.prepend, true, `${event} must be prepended`)
  }
})

test('a write intent waits for the capture, so the bytes stored are the old ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-wire-'))
  try {
    const file = join(root, 'target.txt')
    await writeFile(file, 'before the turn')
    const ctx = fakeCtx(root, { processPath: () => file })
    apply(ctx as unknown as Context)

    const agent = { session: fakeSession() }
    // Open Turn 2 the way the loop does, then let a tool write through the hook.
    // `agent/pre-step` and `tools/pre-execute` are ordinary events: payload, then
    // `next`. Only the `fs/*-intent` waterfalls carry a target argument first.
    for (const handler of ctx.listeners.get('agent/pre-step') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)({ agent, messages: [], turn: 2, step: 1 }, async () => {})
    }
    // Bind the execution to its agent, as the real pipeline does.
    const execution = { agent }
    for (const handler of ctx.listeners.get('tools/pre-execute') ?? []) {
      await (handler.handler as unknown as (
        payload: unknown, next: () => Promise<void>,
      ) => Promise<unknown>)(execution, async () => {})
    }
    for (const { handler } of ctx.listeners.get('fs/write-intent') ?? []) {
      await handler({ targetKey: 'k' }, execution, async () => undefined)
    }
    // The tool writes only after the waterfall settles; the capture must
    // already hold the previous bytes by then.
    await writeFile(file, 'after the turn')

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

    // The decisive check: restoring puts the *old* bytes back, which only holds
    // if the capture finished before the tool's write.
    await restoreSnapshot(stored, { config, overwrite: true })
    assert.equal(await readFile(file, 'utf8'), 'before the turn')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
