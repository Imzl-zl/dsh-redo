/**
 * DOM regression net for "a rewound Turn leaves the screen".
 *
 * The reported session was rewound from its first message; the model context
 * lost every later Turn and the transcript kept showing them. Hiding started
 * from this plugin's own `user` cell, and a goal round renders no such cell, so
 * a rewound goal Turn had nothing to trigger its removal.
 *
 * This drives the **real browser entry** inside a real DOM: `apply()` installs
 * the slot, one Session's event window replays a rewound conversation, and the
 * assertions read the DOM the plugin produced. Nothing here mocks the plugin's
 * own code — only the Host services it injects from.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

/** Compile the real browser entry once; only Host services are replaced. */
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

const react = await import('react')
const jsxRuntime = await import('react/jsx-runtime')

/**
 * One mounted plugin: its registered slot definition and the injected actions.
 * @param events - durable events the Session's window publishes.
 * @returns the registered definition and the actions it injected.
 */
function mount(events) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://127.0.0.1/',
    pretendToBeVisual: true,
  })
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react/jsx-runtime') return jsxRuntime
      throw new Error(`unexpected runtime dependency: ${name}`)
    },
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    MutationObserver: dom.window.MutationObserver,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    crypto: dom.window.crypto,
    File: dom.window.File,
    btoa: dom.window.btoa,
  })
  const { apply } = module.exports

  let injected
  let notify = () => {}
  const sessionId = 'session-rewound'
  const binding = {
    session: {
      getSnapshot: () => ({ running: false }),
      subscribe: () => () => {},
      async readAttachment() { return { ok: false, error: { message: 'not used' } } },
      async prompt() { return { ok: true, value: { accepted: true } } },
    },
    eventSource: {
      getSnapshot: () => ({ entries: events.map(event => ({ type: 'event', event })) }),
      subscribe: (listener) => { notify = listener; return () => { notify = () => {} } },
    },
  }
  apply({
    effect() {},
    locale: { getLocale: () => ({ active: 'zh' }), register() {} },
    slots: {
      inject(_name, factory) { factory() },
      register(definition) { injected = definition.inject(sessionId) },
    },
    sessions: { binding: () => binding },
    conversation: { createDrafts: () => [] },
    uiConversation: { binding: () => ({ target: () => ({ getSnapshot: () => ({ nodes: new Map() }) }) }) },
    remote: { commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) } },
  })
  assert.ok(injected, 'the production user slot must register its actions')
  return {
    actions: injected,
    dom,
    /** Publish a new window, as the Session's event source does. */
    publish(next) {
      binding.eventSource = {
        getSnapshot: () => ({ entries: next.map(event => ({ type: 'event', event })) }),
        subscribe: (listener) => { notify = listener; return () => { notify = () => {} } },
      }
      notify()
    },
  }
}

/**
 * A rewound conversation whose middle Turn is a goal round.
 *
 * Turn 1 answers a human message; Turn 2 is driven by a goal round and renders
 * no `user` cell at all; Turn 3 carries the replacement and the new message.
 */
function rewoundGoalSession() {
  let seq = 0
  const events = []
  const push = (type, surfaceOp, data) => {
    const event = { type, seq: seq++, time: 1_700_000_000_000 + seq, ...surfaceOp === undefined ? {} : { surfaceOp }, ...data === undefined ? {} : { data } }
    events.push(event)
    return event
  }
  push('turn/start', undefined, { turn: 1 })
  const target = push('user/message', 'append', {
    id: 'msg-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'first question' }],
  }).seq
  push('assistant/message', 'append', { turn: 1, step: 1, message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } })
  push('turn/end', undefined, { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', undefined, { turn: 2 })
  push('user/message', 'append', {
    id: 'goal-1', role: 'user', source: { kind: 'goal', goalId: 'g', revision: 1, round: 1 }, content: [{ type: 'text', text: '<goal_round>' }],
  })
  const last = push('assistant/message', 'append', { turn: 2, step: 1, message: { id: 'a-2', role: 'assistant', content: [{ type: 'text', text: 'goal answer' }] } }).seq
  push('turn/end', undefined, { turn: 2, reason: { kind: 'completed' } })
  push('turn/start', undefined, { turn: 3 })
  push('system/message', { op: 'replace', startSeq: target, endSeq: last }, {
    turn: 3, step: 1, message: { id: 'replacement', role: 'system', source: { kind: 'system-prompt' }, content: [] },
  })
  push('user/message', 'append', {
    id: 'msg-2', role: 'user', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: 'first question, again' }],
  })
  push('turn/end', undefined, { turn: 3, reason: { kind: 'completed' } })
  return events
}

const options = { timeout: 60_000 }

test('a rewound goal turn is reported as hidden although it has no user message', options, () => {
  const { actions } = mount(rewoundGoalSession())
  const turns = actions.hiddenTurns()
  assert.equal(turns.includes(2), true, `turn 2 must leave the screen; got [${turns.join(',')}]`)
  assert.equal(turns.includes(1), true, 'turn 1 is rewound too')
  assert.equal(turns.includes(3), false, 'the turn carrying the new message stays')
})

test('an untouched goal turn is not hidden', options, () => {
  const events = rewoundGoalSession().filter(event => event.type !== 'system/message')
  const { actions } = mount(events)
  // The array comes from the plugin's own realm, so compare its contents.
  assert.equal(actions.hiddenTurns().length, 0)
})

test('the reported session replays into the same answer', options, () => {
  // The real log, trimmed: turns 1..11, with the rewind that removed turns 1..10.
  const fixture = JSON.parse(readFileSync(
    fileURLToPath(new URL('./fixtures/reported-session.json', import.meta.url)), 'utf8',
  ))
  const { actions } = mount(fixture.events)
  const turns = [...actions.hiddenTurns()]
  assert.deepEqual(turns, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
})

test('the reported session is kept as an event shape, not as a transcript', options, () => {
  // This fixture is a regression net for the derivation, which reads turn
  // numbers, surface markers and message sources — nothing else. Committing the
  // whole transcript made it 2.4 MB for 256 events, so the trim keeps the shape
  // and the file stays reviewable.
  const path = fileURLToPath(new URL('./fixtures/reported-session.json', import.meta.url))
  const size = readFileSync(path).byteLength
  assert.ok(size < 200_000, `the fixture grew to ${String(size)} bytes; trim it back to its event shape`)
})
