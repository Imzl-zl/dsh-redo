/**
 * The rewind-and-restore path as the button drives it.
 *
 * The unit tests prove the store and the restore; the wiring test proves the
 * host captures before a write. What none of them covers is the promise the UI
 * actually makes: clicking the restore choice must put the files back **in the
 * same step as the rewind**, so the conversation and the workspace never
 * disagree about what happened.
 *
 * That path is the command→plan→request chain, and each hop has a failure mode
 * worth pinning:
 *
 * - the `?` probe must not arm or write anything, or a confirmation that is
 *   cancelled would still leave the next send rewinding;
 * - `files` must survive from the command through `agent/pre-step` to
 *   `agent/request`, because the plan is rebuilt at each hop;
 * - the restore must run **before** the surface replace commits.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { readTurnSnapshot } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'

/** One listener as the fake context keeps it. */
interface Listener {
  readonly handler: (...args: readonly unknown[]) => Promise<unknown>
}

/** A session whose surface holds `nodes` and which records appends. */
function fakeSession(nodes: readonly number[], events: ReadonlyMap<number, unknown>) {
  const appends: unknown[] = []
  // The message at seq 9 was sent in Turn 4, so the snapshot of Turn 4 is the
  // one a rewind of it restores.
  const log = [
    { type: 'turn/start', seq: 8, data: { turn: 4 } },
    { type: 'user/message', seq: 9, data: { source: { kind: 'user' } } },
  ]
  return {
    id: 'session-restore',
    surface: { nodes },
    appends,
    eventAt: (seq: number) => events.get(seq),
    snapshotEvents: () => log,
    append: (...args: readonly unknown[]) => { appends.push(args) },
  }
}

/** A context carrying the services the recorder needs, plus its command registry. */
function fakeCtx(home: string, file: string) {
  const listeners = new Map<string, Listener[]>()
  const commands = new Map<string, { handler: (invocation: unknown) => unknown }>()
  const services = new Map<string, unknown>([
    ['dshHomePath', (...segments: string[]) => join(home, ...segments)],
    ['fs', { processPath: () => file }],
  ])
  const ctx = {
    listeners,
    registered: commands,
    logger: { warn() {} },
    on(event: string, handler: Listener['handler']) {
      const list = listeners.get(event) ?? []
      list.push({ handler })
      listeners.set(event, list)
      return () => {}
    },
    effect(factory: () => (() => void) | void) { factory() },
    get(name: string) { return services.get(name) },
    commands: {
      register(command: { name: string, handler: (invocation: unknown) => unknown }) {
        commands.set(command.name, command)
        return () => {}
      },
    },
  }
  return ctx
}

/** Fire every listener of `event`, awaiting each. */
async function fire(ctx: ReturnType<typeof fakeCtx>, event: string, ...args: readonly unknown[]): Promise<void> {
  for (const { handler } of ctx.listeners.get(event) ?? []) await handler(...args)
}

/** Run the one command this plugin registers. */
async function run(ctx: ReturnType<typeof fakeCtx>, agent: unknown, rawInput: string): Promise<{ kind: string, text?: string }> {
  const command = ctx.registered.get('redo')
  assert.ok(command !== undefined, 'the /redo command was not registered')
  return await command.handler({
    agent, rawInput, commandId: 'test', attachments: [], signal: new AbortController().signal,
  }) as { kind: string, text?: string }
}

/** Execute one action under a session whose surface is `[1, 9]` with a user message at 9. */
async function scene(action: (ctx: ReturnType<typeof fakeCtx>, agent: unknown) => Promise<void>, file: string, root: string) {
  const events = new Map<number, unknown>([[9, { type: 'user/message', data: { source: { kind: 'user' } } }]])
  const session = fakeSession([1, 9], events)
  const agent = { session }
  const ctx = fakeCtx(root, file)
  apply(ctx as unknown as Context)
  // One Turn wrote the file: open it, bind the tool, let it write, close it.
  await fire(ctx, 'agent/pre-step', { agent, messages: [], turn: 4, step: 1 }, async () => {})
  const execution = { agent }
  await fire(ctx, 'tools/pre-execute', execution, async () => {})
  await fire(ctx, 'fs/write-intent', { targetKey: 'k' }, execution, async () => undefined)
  await writeFile(file, 'written by the turn')
  await fire(ctx, 'session/event', session, { type: 'turn/end', data: { turn: 4 } })
  await action(ctx, agent)
  return { ctx, agent, session }
}

/**
 * Wait until the closed Turn's index exists.
 *
 * Closing writes the index without blocking `turn/end`, so a caller that reads
 * immediately can legitimately see nothing yet.
 * @param config - store root the recorder writes to.
 * @param turn - Turn whose index is awaited.
 */
async function waitForIndex(config: StoreConfig, turn: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await readTurnSnapshot(config, 'session-restore', turn) !== undefined) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`turn ${turn} never wrote an index`)
}

test('an ordinary arm keeps the workspace untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-plain-'))
  try {
    const file = join(root, 'code.js')
    await writeFile(file, 'original')
    const { ctx, agent, session } = await scene(async (context, target) => {
      await waitForIndex({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 4)
      // No `files` word: arming alone must not restore anything.
      assert.equal((await run(context, target, '9')).kind, 'success')
    }, file, root)

    assert.equal(await readFile(file, 'utf8'), 'written by the turn', 'arming must not restore')
    // Armed without the `files` word, the next send still rewinds — it just
    // leaves the workspace alone, which is the distinction this pins.
    await fire(ctx, 'agent/pre-step', { agent, messages: [{ source: { kind: 'user', rpcId: 'x' } }], turn: 6, step: 1 }, async () => {})
    await fire(ctx, 'agent/request', { agent, turn: 6, step: 1 }, async () => {})
    assert.equal(session.appends.length, 1, 'the plain arm still rewinds the conversation')
    assert.equal(await readFile(file, 'utf8'), 'written by the turn', 'the plain arm must not touch files')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('the file choice restores the workspace in the same step as the rewind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-both-'))
  try {
    const file = join(root, 'code.js')
    await writeFile(file, 'original')
    const { ctx, agent, session } = await scene(async (context, target) => {
      // Wait for the closed Turn's index, then arm with the file choice.
      await waitForIndex({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 4)
      const armed = await run(context, target, '9 files')
      assert.equal(armed.kind, 'success', 'arming with files must succeed')
    }, file, root)

    // The human sends the replacement; the loop opens turn 5.
    await fire(ctx, 'agent/pre-step', { agent, messages: [{ source: { kind: 'user', rpcId: 'b0b0' } }], turn: 5, step: 1 }, async () => {})
    await fire(ctx, 'agent/request', { agent, turn: 5, step: 1 }, async () => {})

    assert.equal(await readFile(file, 'utf8'), 'original', 'the file choice must put the old bytes back')
    assert.equal(session.appends.length, 1, 'the rewind must still land exactly once')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the plain edit choice leaves the files alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-nofiles-'))
  try {
    const file = join(root, 'code.js')
    await writeFile(file, 'original')
    const { ctx, agent, session } = await scene(async (context, target) => {
      await waitForIndex({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 4)
      // No `files` word: the retraction keeps the workspace as it is.
      assert.equal((await run(context, target, '9')).kind, 'success')
    }, file, root)

    await fire(ctx, 'agent/pre-step', { agent, messages: [{ source: { kind: 'user', rpcId: 'b0b0' } }], turn: 5, step: 1 }, async () => {})
    await fire(ctx, 'agent/request', { agent, turn: 5, step: 1 }, async () => {})

    assert.equal(await readFile(file, 'utf8'), 'written by the turn', 'the plain choice must not touch files')
    assert.equal(session.appends.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the restore-only choice puts the files back without touching the conversation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-onlyfiles-'))
  try {
    const file = join(root, 'code.js')
    await writeFile(file, 'original')
    const { ctx, agent, session } = await scene(async (context, target) => {
      await waitForIndex({ root: join(root, 'redo', 'snapshots'), maxBytes: 1024 * 1024 }, 4)
      // `restore` acts immediately: no arm, no pending send.
      const restored = await run(context, target, '9 restore')
      assert.equal(restored.kind, 'success', 'restore-only must succeed')
      assert.equal(await readFile(file, 'utf8'), 'original', 'the files come back right away')
    }, file, root)

    // Cline's "Restore Files": the workspace is undone, the discussion is kept.
    assert.equal(session.appends.length, 0, 'restore-only must not rewrite the log')
    assert.equal(await readFile(file, 'utf8'), 'original')

    // And nothing was armed, so a later send is an ordinary one.
    await fire(ctx, 'agent/pre-step', { agent, messages: [{ source: { kind: 'user', rpcId: 'plain' } }], turn: 5, step: 1 }, async () => {})
    await fire(ctx, 'agent/request', { agent, turn: 5, step: 1 }, async () => {})
    assert.equal(session.appends.length, 0, 'a plain send after restore-only must not rewind')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('restore-only refuses a turn that recorded no files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-onlyfiles-empty-'))
  try {
    const file = join(root, 'code.js')
    await writeFile(file, 'original')
    const { ctx } = await scene(async (context, target) => {
      // Turn 4 has a snapshot here, so ask about a message in a turn that does not.
      const result = await run(context, target, '77 restore')
      assert.equal(result.kind, 'error', 'an unknown target is refused, not silently ignored')
    }, file, root)
    assert.ok(ctx !== undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})