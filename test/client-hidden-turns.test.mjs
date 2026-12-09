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
 * One Session event window, as the controller publishes it.
 *
 * The Host mints a **new** object every time it re-materializes a Session, and
 * notifies its subscribers only while it is alive, so identity is the contract
 * this file tests against.
 * @param events - durable events the window holds.
 * @returns the window publication stand-in.
 */
function makeSource(events) {
  const listeners = new Set()
  const source = {
    entries: events,
    getSnapshot: () => ({ entries: source.entries.map(event => ({ type: 'event', event })) }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** One live append: extend the window, then wake every subscriber. */
    publish(next) {
      source.entries = next
      for (const listener of [...listeners]) listener()
    },
    /** @returns the number of live subscriptions, so a leak is assertable. */
    get subscriptionCount() { return listeners.size },
  }
  return source
}

/**
 * One Session's running-state store, replaced together with the Session.
 * @param running - initial running state.
 * @returns the store stand-in.
 */
function makeSession(running = false) {
  const listeners = new Set()
  const session = {
    running,
    getSnapshot: () => ({ running: session.running }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async readAttachment() { return { ok: false, error: { message: 'not used' } } },
    async prompt() { return { ok: true, value: { accepted: true } } },
    /** Flip the running state, as the Host does when a Turn starts or closes. */
    setRunning(next) {
      session.running = next
      for (const listener of [...listeners]) listener()
    },
  }
  return session
}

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
  const sessionId = 'session-rewound'
  // The Host's reference-count publication: it fires when the last view releases
  // the Session and when a view retains it again.
  let notifyRetention = () => {}
  let source = makeSource(events)
  let session = makeSession()
  let binding = { session, eventSource: source }
  apply({
    effect() {},
    locale: { getLocale: () => ({ active: 'zh' }), register() {} },
    slots: {
      inject(_name, factory) { factory() },
      register(definition) { injected = definition.inject(sessionId) },
    },
    sessions: {
      binding: () => binding,
      retainInfo: () => ({
        getSnapshot: () => ({ referenceCount: 1, retainedBy: {} }),
        subscribe: (listener) => {
          notifyRetention = listener
          return () => { notifyRetention = () => {} }
        },
      }),
      scope: () => undefined,
    },
    conversation: { createDrafts: () => [] },
    uiConversation: { binding: () => ({ target: () => ({ getSnapshot: () => ({ nodes: new Map() }) }) }) },
    remote: { commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) } },
  })
  assert.ok(injected, 'the production user slot must register its actions')
  return {
    actions: injected,
    dom,
    /** @returns the window the current binding publishes. */
    get source() { return source },
    /** @returns the running-state store of the current binding. */
    get session() { return session },
    /**
     * Release and re-materialize the Session, exactly as the controller does
     * when a view is closed and reopened: a new Session, a new event window, and
     * a retention publication — the old window never notifies again.
     * @param next - events the new window already holds.
     */
    rebind(next) {
      source = makeSource(next)
      session = makeSession()
      binding = { session, eventSource: source }
      notifyRetention()
    },
    /**
     * One live append on the window the current binding publishes.
     * @param next - complete window after the append.
     */
    publish(next) {
      source.publish(next)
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

/**
 * A Session whose two Turns are still on the surface.
 * @returns the durable events, oldest first.
 */
function liveSession() {
  let seq = 0
  const events = []
  const push = (type, surfaceOp, data) => {
    const event = { type, seq: seq++, time: 1_700_000_000_000 + seq, ...surfaceOp === undefined ? {} : { surfaceOp }, ...data === undefined ? {} : { data } }
    events.push(event)
    return event
  }
  push('turn/start', undefined, { turn: 1 })
  push('user/message', 'append', {
    id: 'msg-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'first question' }],
  })
  push('assistant/message', 'append', { turn: 1, step: 1, message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } })
  push('turn/end', undefined, { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', undefined, { turn: 2 })
  push('user/message', 'append', {
    id: 'msg-2', role: 'user', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: 'second question' }],
  })
  push('turn/end', undefined, { turn: 2, reason: { kind: 'completed' } })
  return events
}

/**
 * The same Session after `撤回`: Turn 3 appends the surface replacement, which
 * is the only durable record that Turn 1 left the conversation.
 * @param base - events of {@link liveSession}.
 * @returns the window with the retraction appended.
 */
function retractedSession(base) {
  let seq = base.length
  const events = [...base]
  const push = (type, surfaceOp, data) => {
    const event = { type, seq: seq++, time: 1_700_000_000_000 + seq, ...surfaceOp === undefined ? {} : { surfaceOp }, ...data === undefined ? {} : { data } }
    events.push(event)
    return event
  }
  push('command/run', undefined, { commandId: 'cmd-1', name: 'redo', args: ' 1', source: { kind: 'user' } })
  push('turn/start', undefined, { turn: 3 })
  push('system/message', { op: 'replace', startSeq: base[1].seq, endSeq: base[2].seq }, {
    message: { id: 'replacement', role: 'system', source: { kind: 'system-prompt' }, content: [] },
  })
  push('turn/end', undefined, { turn: 3, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'dsh-redo/retract' } } })
  return events
}

// The reported bug: a view was closed and reopened, so the controller dropped
// the Session and minted a new one with a new event window. The plugin's
// per-Session table kept the subscription it took on the dead window, so a
// retraction appended afterwards never republished the table: the message stayed
// on screen until some unrelated remount read the window again.
test('a retraction appended after the Session was re-materialized is still hidden', options, () => {
  const target = 1
  const base = liveSession()
  const harness = mount(base)
  assert.equal(harness.actions.isHidden(target), false, 'nothing has been retracted yet')

  // Reopen the Session: new Session, new window, retention republication.
  harness.rebind(base)
  // The retraction then lands as a live append on the *new* window.
  harness.publish(retractedSession(base))

  assert.equal(harness.actions.isHidden(target), true, 'the retracted message must leave the conversation')
  assert.deepEqual([...harness.actions.hiddenTurns()].sort((left, right) => left - right), [1, 3])
})

// The same defect on the other cached feed: the running flag stopped waking the
// row after a reopen, so the action row kept whatever disabled state it had.
test('the running flag keeps notifying after the Session was re-materialized', options, () => {
  const harness = mount(liveSession())
  const seen = []
  const stop = harness.actions.subscribeRunning(() => seen.push(harness.actions.isRunning()))
  harness.rebind(liveSession())
  const before = seen.length

  harness.session.setRunning(true)

  assert.equal(seen.length > before, true, 'the row must be woken by the live Session, not the dead one')
  assert.equal(harness.actions.isRunning(), true)
  stop()
})
