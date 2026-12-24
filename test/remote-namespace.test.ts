/**
 * Remote namespace resolution across cordis associated-service generations.
 *
 * The real-host bug class here is service lookup, not string formatting: a
 * dotted key keeps a fiber pending forever on a cordis that only knows `:`, and
 * a colon key is unknown on cordis 4.2.1. The current cordis (4.2.2) is exercised
 * for real; the legacy spelling is exercised through a minimal `get` because only
 * 0.3 hosts ship cordis 4.2.1.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { remoteNamespaceOf } from '../src/client/remote-namespace.ts'

test('a real cordis 4.2.2 context resolves the colon namespace through ctx.get without an associated inject key', async () => {
  const ctx = new Context()
  const remote = { parent: true }
  const commands = { execute: async () => ({ kind: 'success' }) }
  const disposeRemote = ctx.reflect.provide('remote', remote)
  const disposeCommands = ctx.reflect.provide('remote:commands', commands)
  try {
    let seen: unknown
    const fiber = await ctx.plugin({
      name: 'redo-remote-probe',
      inject: ['remote'],
      apply(sub) {
        seen = remoteNamespaceOf(sub, 'commands')
      },
    })
    assert.equal(seen, commands, 'the plugin fiber must find the colon namespace while injecting only remote')
    await fiber.dispose()
  } finally {
    disposeCommands()
    disposeRemote()
  }
})

test('the legacy dotted key is still resolved, and missing services are absent', () => {
  const service = { execute: async () => ({ kind: 'success' }) }
  assert.equal(
    remoteNamespaceOf({ get: (name: string) => (name === 'remote:commands' ? service : undefined) }, 'commands'),
    service,
    'the canonical colon key wins',
  )
  assert.equal(
    remoteNamespaceOf({ get: (name: string) => (name === 'remote.commands' ? service : undefined) }, 'commands'),
    service,
    'DSH 0.3 (cordis 4.2.1) only knows the dotted key',
  )
  assert.equal(remoteNamespaceOf({ get: () => undefined }, 'commands'), undefined)
  assert.equal(remoteNamespaceOf({}, 'commands'), undefined)
})
