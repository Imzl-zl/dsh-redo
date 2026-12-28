/**
 * Real Cordis activation (S14).
 *
 * Every other host test drives `apply` with a hand-written context object. That
 * proves the plugin's *logic*, not its **wiring**: a wrong `inject` name, an
 * `effect` that returns nothing to dispose, an event registered on a context that
 * never contained it, or a lock that is never released would all pass there and
 * fail in a real installation.
 *
 * So this test uses the vendored `@deepseek-ai/cordis` itself: services are
 * registered through `ctx.reflect.provide`, the plugin is loaded with
 * `ctx.plugin({ name, apply, inject })`, and the assertions are about what the
 * fiber and the process did — active, published row, lock file, released on
 * dispose.
 */

import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'

import { apply, inject, name } from '../src/index.ts'

/** The services this plugin declares, with the smallest faithful stand-ins. */
function fakeServices(home: string, registered: unknown[]) {
  return {
    fs: { processPath: (target: { path?: string } | undefined) => target?.path },
    agents: { list: () => [], get: () => undefined },
    commands: {
      register: (definition: unknown) => {
        registered.push(definition)
        return () => {}
      },
    },
    dshHomePath: (...segments: string[]) => join(home, ...segments),
  }
}

/**
 * Load the plugin into a real context.
 * @param home - `$DSH_HOME` stand-in.
 * @returns the context, the fiber, and the store root the plugin computed.
 */
async function activate(home: string) {
  const ctx = new Context()
  /** The command definitions this instance registered, in order. */
  const commands: unknown[] = []
  const services = fakeServices(home, commands)
  const provided = Object.entries(services).map(([serviceName, value]) => (
    ctx.reflect.provide(serviceName as never, value as never)
  ))
  const fiber = await ctx.plugin({ name, apply, inject }, {})
  return { ctx, fiber, commands, storeRoot: join(home, 'redo', 'snapshots'), provided }
}

test('the plugin reaches ACTIVE in a real context with the services it declares', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-activation-'))
  try {
    const { ctx, fiber, storeRoot, provided } = await activate(home)
    try {
      // 2 is `FiberState.ACTIVE`: every declared service was resolvable and the
      // plugin body ran to completion instead of waiting on an unmet dependency.
      assert.equal(fiber.state, 2, 'a pending fiber means an inject name nobody provides')

      // The lock is the activation's own side effect: it proves `apply` reached the
      // writer-acquisition step with the real store root rather than a guessed one.
      const lock = JSON.parse(await readFile(join(storeRoot, 'writer.lock'), 'utf8')) as {
        readonly token: string, readonly pid: number, readonly host: string,
      }
      assert.equal(typeof lock.token, 'string')
      assert.equal(lock.pid, process.pid, 'the lock names this process')

      // A real emit, from a real context, through the declared event: this is the
      // path the webserver takes, not a function called by the test.
      const table: unknown[] = []
      ctx.emit(ctx, 'webserver/index-inject', table, { principal: { kind: 'owner' } })
      assert.equal(table.length, 1, 'the plugin must contribute exactly one startup row')
      const row = table[0] as { kind: string, name: string, value: { snapshotRoot: string | null } }
      assert.equal(row.name, '__DSH_REDO_BOOT__')
      assert.equal(row.value.snapshotRoot, storeRoot)

      const otherTable: unknown[] = []
      ctx.emit(ctx, 'webserver/index-inject', otherTable, { principal: { kind: 'client' } })
      assert.equal((otherTable[0] as { value: { snapshotRoot: string | null } }).value.snapshotRoot, null)
    } finally {
      await fiber.dispose()
      for (const dispose of provided) dispose()
    }

    // 4 is `FiberState.DISPOSED`.
    assert.equal(fiber.state, 4, 'disposal must finish, not linger in UNLOADING')
    await assert.rejects(readFile(join(storeRoot, 'writer.lock'), 'utf8'), 'disposing must release the writer lock')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a second activation in the same process becomes a reader, not a second writer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-activation-'))
  const first = await activate(home)
  try {
    assert.equal(first.fiber.state, 2)
    // The second plugin instance has the same home, so it cannot take the lock.
    // It must still activate (a reader is a supported state) and must not publish
    // a store root it does not own the writer for.
    const second = await activate(home)
    try {
      assert.equal(second.fiber.state, 2, 'the reader must not stay pending')
      const lock = await readFile(join(second.storeRoot, 'writer.lock'), 'utf8')
      assert.match(lock, new RegExp(`"pid":${String(process.pid)}`, 'u'))
    } finally {
      await second.fiber.dispose()
      for (const dispose of second.provided) dispose()
    }
    // The first is still the writer: the second releasing must not remove its lock.
    await readFile(join(first.storeRoot, 'writer.lock'), 'utf8')
  } finally {
    await first.fiber.dispose()
    for (const dispose of first.provided) dispose()
    await rm(home, { recursive: true, force: true })
  }
})

test('the command it registers is a real CommandDefinition and refuses bad input cleanly', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-redo-activation-'))
  const instance = await activate(home)
  try {
    assert.equal(instance.commands.length, 1, 'exactly one command, or the slash menu shows duplicates')
    // The annotation is the check: this object must satisfy the host's own
    // `CommandDefinition`, not a shape this plugin invented.
    const definition = instance.commands[0] as CommandDefinition
    assert.equal(definition.name, 'redo')
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 0, 'the discovery UI shows this text')
    assert.equal(definition.input?.hint, '<message seq> [files|restore|retry|retry-files]')

    // The parse happens before the agent is touched, so a malformed input must be
    // a clean error result rather than a throw out of the command handler.
    const invocation = {
      commandId: 'command-1',
      agent: {},
      rawInput: 'not-a-seq',
      attachments: [],
    } as unknown as CommandInvocation
    const result: CommandResult = await definition.handler(invocation)
    assert.equal(result.kind, 'error')
    assert.match(result.kind === 'error' ? result.text : '', /usage/u)
  } finally {
    await instance.fiber.dispose()
    for (const dispose of instance.provided) dispose()
    await rm(home, { recursive: true, force: true })
  }
})
