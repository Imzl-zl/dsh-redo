/**
 * Real Cordis activation of the browser half.
 *
 * The other client tests drive `apply` with hand-written context objects. That
 * proves component logic, not that the declared `inject` list resolves on a real
 * Cordis: a removed or renamed service key would leave the fiber PENDING in a
 * live host while every fake-ctx test stays green. This test loads the production
 * browser bundle into a real `@deepseek-ai/cordis` context whose `remote`
 * namespaces use the current colon service keys.
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { Context } from '@deepseek-ai/cordis'

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1/' })
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node']) {
  const value = dom.window[name]
  if (value !== undefined) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}

const react = await import('react')
const jsxRuntime = await import('react/jsx-runtime')
const reactDom = await import('react-dom')

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/index.tsx', import.meta.url))],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  packages: 'external',
  define: { 'process.env.NODE_ENV': '"development"' },
})

const module = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
  module,
  module.exports,
  (name) => {
    if (name === 'react') return react
    if (name === 'react/jsx-runtime') return jsxRuntime
    if (name === 'react-dom') return reactDom
    throw new Error(`unexpected runtime dependency: ${name}`)
  },
)
const { apply, inject, name } = module.exports

test('the browser plugin reaches ACTIVE on the pinned Cordis graph with colon remote namespaces', async () => {
  const ctx = new Context()
  const provided = [
    ['locale', { register: () => () => {} }],
    ['slots', { inject: (_key, callback) => { callback(); return () => {} }, register: () => () => {} }],
    ['sessions', {
      binding: () => undefined,
      retainInfo: () => ({ getSnapshot: () => ({}), subscribe: () => () => {} }),
      scope: () => undefined,
    }],
    ['conversation', { createDrafts: () => [] }],
    ['uiConversation', { binding: () => ({ target: () => ({ getSnapshot: () => ({}) }) }) }],
    ['remote', {}],
    ['remote:commands', { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) }],
    ['remote:workspaceFiles', { readBytes: async () => ({ ok: false, error: { message: 'missing' } }) }],
  ].map(([serviceName, value]) => ctx.reflect.provide(serviceName, value))
  try {
    const fiber = await ctx.plugin({ name, apply, inject }, {})
    assert.equal(fiber.state, 2, 'a pending fiber means an inject name the client host does not provide')
    await fiber.dispose()
  } finally {
    for (const dispose of provided.reverse()) dispose()
  }
})
