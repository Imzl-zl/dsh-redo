/**
 * The boot row and its parser.
 *
 * The row is the only thing the page gets from the Host about this plugin's
 * store, so these tests pin the two rules that make it safe: the root is for the
 * **owner** only, and a value the page cannot parse is `null` — never a root that
 * would redirect a read.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'
import { BOOT_GLOBAL, bootInjection, parseBootInfo } from '../src/boot.ts'

const OWNER = { principal: { kind: 'owner' } }
const OTHER = { principal: { kind: 'client' } }

test('the owner page learns the real store root, and nothing else does', () => {
  const root = join(tmpdir(), 'dsh-redo-store')
  const ownerRow = bootInjection(root, OWNER, '\\')
  assert.equal(ownerRow.kind, 'global')
  assert.equal(ownerRow.name, BOOT_GLOBAL)
  assert.equal(ownerRow.value.snapshotRoot, root)
  assert.equal(ownerRow.value.schema, 1)
  assert.ok(ownerRow.value.pathSeparator === '/' || ownerRow.value.pathSeparator === '\\')

  assert.equal(bootInjection(root, OTHER, '\\').value.snapshotRoot, null, 'a non-owner page gets no path')
  assert.equal(bootInjection(root, undefined, '\\').value.snapshotRoot, null, 'no peer means no path')
  assert.equal(bootInjection(undefined, OWNER, '/').value.snapshotRoot, null, 'a Host without a home has no store')
})

test('the row carries no credential, profile or index content', () => {
  const row = bootInjection(join(tmpdir(), 'store'), OWNER, '/')
  assert.deepEqual(Object.keys(row.value).sort(), ['pathSeparator', 'schema', 'snapshotRoot'])
})

test('a value the page cannot parse is null, not a partially trusted root', () => {
  assert.deepEqual(parseBootInfo({ schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/' }), {
    schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/',
  })
  assert.deepEqual(parseBootInfo({ schema: 1, snapshotRoot: null, pathSeparator: '\\' }), {
    schema: 1, snapshotRoot: null, pathSeparator: '\\',
  })
  assert.equal(parseBootInfo(undefined), null)
  assert.equal(parseBootInfo(null), null)
  assert.equal(parseBootInfo({ schema: 2, snapshotRoot: '/x', pathSeparator: '/' }), null, 'a future schema is not this one')
  assert.equal(parseBootInfo({ schema: 1, snapshotRoot: 'relative/store', pathSeparator: '/' }), null)
  assert.equal(parseBootInfo({ schema: 1, snapshotRoot: '', pathSeparator: '/' }), null)
  assert.equal(parseBootInfo({ schema: 1, snapshotRoot: '/x', pathSeparator: '/' , extra: 1 })?.snapshotRoot, '/x')
  assert.equal(parseBootInfo({ schema: 1, pathSeparator: '/' }), null, 'a missing root is not "no root"')
  assert.equal(parseBootInfo({ schema: 1, snapshotRoot: '/x', pathSeparator: 'x' }), null)
})

test('the plugin registers the injection listener and pushes its own row for an owner page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-boot-'))
  try {
    const handlers = new Map()
    const services = new Map<string, unknown>([
      ['dshHomePath', (...segments: string[]) => join(root, ...segments)],
      ['fs', { processPath: (target: { path?: string }) => target.path }],
    ])
    apply({
      logger: { warn() {}, info() {} },
      on(event: string, handler: unknown) {
        handlers.set(event, handler)
        return () => {}
      },
      effect(factory: () => (() => void) | void) { factory() },
      get(name: string) { return services.get(name) },
      commands: { register() { return () => {} } },
    } as unknown as Context)

    const handler = handlers.get('webserver/index-inject') as (table: { push(row: unknown): void }, peer: unknown) => void
    assert.equal(typeof handler, 'function', 'the plugin must contribute a startup row')

    const ownerTable: unknown[] = []
    handler({ push: row => ownerTable.push(row) }, OWNER)
    assert.equal(ownerTable.length, 1)
    const row = ownerTable[0] as { kind: string, name: string, value: { snapshotRoot: string | null } }
    assert.equal(row.kind, 'global')
    assert.equal(row.name, BOOT_GLOBAL)
    assert.equal(row.value.snapshotRoot, join(root, 'redo', 'snapshots'), 'the root is the store this process uses')

    const otherTable: unknown[] = []
    handler({ push: row => otherTable.push(row) }, OTHER)
    assert.equal((otherTable[0] as { value: { snapshotRoot: string | null } }).value.snapshotRoot, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
