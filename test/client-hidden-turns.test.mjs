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
const reactDom = await import('react-dom')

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
  let entries = events.map(event => ({ type: 'event', event }))
  let entriesReads = 0
  let snapshot
  const update = (next, change) => {
    entries = next
    snapshot = {
      // Match the real SessionEventWindow: stable identity and lazy entries,
      // with an exact delta and monotonically increasing revision.
      get entries() { entriesReads += 1; return next },
      revision: (snapshot?.revision ?? -1) + 1,
      hasMore: false,
      change,
    }
    for (const listener of [...listeners]) listener()
  }
  const source = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Replace or page the window, as the Host does on a cold read. */
    publish(next) {
      const wrapped = next.map(event => ({ type: 'event', event }))
      update(wrapped, { kind: 'replace', entries: wrapped })
    },
    append(entry) { update([...entries, entry], { kind: 'append', entries: [entry] }) },
    settle(entry) {
      const next = entries.filter(candidate => candidate.type !== 'transient')
      if (entry !== undefined) next.push(entry)
      update(next, { kind: 'settle-assistant', attemptId: 'attempt', ...(entry === undefined ? {} : { entry }) })
    },
    get entriesReads() { return entriesReads },
    /** @returns the number of live subscriptions, so a leak is assertable. */
    get subscriptionCount() { return listeners.size },
  }
  update(entries, { kind: 'replace', entries })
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
 * One Chat node store, in the shape the Host publishes.
 *
 * The shipped `ChatNodeStore` is a live reader: `get`, `source`,
 * `bottomSource`, `turnDataSource`, `processSource` and `values`, and **no
 * `size`**. This double offers `values` alone — the only member this plugin
 * reads — because a `Map` here quietly lent the plugin a `size` that the real
 * store does not have, which is how `nodes.size` survived on a store whose
 * emptiness cannot be asked that way.
 *
 * @param nodes - materialized nodes, in the order the store should report them.
 * @param onScan - called once per `values()` read, so a test can count traversals.
 * @returns the store face.
 */
function chatNodeStore(nodes, onScan = () => {}) {
  return {
    values() {
      onScan()
      return nodes
    },
  }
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
      if (name === 'react-dom') return reactDom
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
    AbortController: dom.window.AbortController ?? globalThis.AbortController,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    crypto: dom.window.crypto,
    File: dom.window.File,
    btoa: dom.window.btoa,
  })
  const { apply } = module.exports

  const faces = new Map()
  const slotNames = []
  const sessionId = 'session-rewound'  // The Host's reference-count publication: it fires when the last view releases
  // the Session and when a view retains it again.
  let notifyRetention = () => {}
  let source = makeSource(events)
  let session = makeSession()
  let binding = { session, eventSource: source }
  let conversationSnapshot = { nodes: chatNodeStore([]) }
  let nodeScans = 0
  const commands = { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) }
  apply({
    effect() {},
    get(name) {
      return name === 'remote:commands' ? commands : undefined
    },
    // No getLocale: the seats translate through the 	 the slot hands them, so
    // a plugin that still resolved the locale itself would crash here.
    locale: { register() {} },
    slots: {
      inject(_name, factory) { factory() },
      register(definition) {
        const face = definition.inject(sessionId)
        slotNames.push(definition.name)
        // Two registrations share the input dock, so the id is part of the key.
        faces.set(`${definition.name}:${definition.id}`, face)
        return () => {}
      },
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
    uiConversation: { binding: () => ({ target: () => ({ getSnapshot: () => conversationSnapshot }) }) },
  })
  assert.ok(faces.has('conversation.chat.turnTail:redo-actions'), 'the Turn-tail actions seat must register')
  assert.ok(faces.has('conversation.input.dock:redo-visibility'), 'the visibility seat must register')
  assert.ok(faces.has('conversation.input.dock:redo-panel'), 'the confirmation panel must register')
  return {
    actions: faces.get('conversation.chat.turnTail:redo-actions'),
    visibility: faces.get('conversation.input.dock:redo-visibility'),
    panel: faces.get('conversation.input.dock:redo-panel'),
    /** @returns every slot name the plugin registered, in order. */
    get slotNames() { return slotNames },
    dom,
    /** @returns the window the current binding publishes. */
    get source() { return source },
    /** @returns the running-state store of the current binding. */
    get session() { return session },
    get nodeScans() { return nodeScans },
    setConversation(nodes) {
      // The real Chat builder mints a new snapshot after every node update.
      conversationSnapshot = { nodes: chatNodeStore(nodes, () => { nodeScans += 1 }) }
    },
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

// Operation counts are deterministic: no wall-clock threshold on a shared CI
// runner. All queries still go through the production slot's real actions.
test('one stable event window is unwrapped once across subscriptions and action reads', options, t => {
  const harness = mount(retractedSession(liveSession()))
  const { actions, visibility, source } = harness
  const before = source.entriesReads
  const stops = []
  for (let row = 0; row < 100; row += 1) {
    stops.push(visibility.subscribeSuperseded(() => {}))
    assert.equal(visibility.hiddenTurns().includes(1), true)
    assert.equal(actions.laterTurns(5), 0)
    assert.equal(actions.fileChanges(5), 'none')
  }
  for (const stop of stops) stop()
  const reads = source.entriesReads - before
  t.diagnostic(`100 subscribers and 200 action reads: plugin event-window reads/unwraps=${reads}`)
  assert.equal(reads, 0, 'unchanged windows must reuse their already unwrapped events')
})

test('command keys reuse a stable chat snapshot and invalidate for both nodes and rewinds', options, t => {
  const harness = mount(liveSession())
  const retracted = retractedSession(liveSession())
  const sourceEventSeq = retracted.find(event => event.type === 'system/message').seq
  const card = { kind: 'command', data: {
    kind: 'command', name: 'redo', args: ' 1', commandId: 'r', seq: 7, time: 1700000000000,
    outcome: { kind: 'success', sourceEventSeq },
  } }
  harness.setConversation([card])
  for (let row = 0; row < 100; row += 1) assert.deepEqual([...harness.visibility.shadowedCommandKeys()], [])
  const stable = harness.nodeScans
  harness.publish(retracted)
  assert.deepEqual([...harness.visibility.shadowedCommandKeys()], ['commandr'], 'rewind invalidates the same chat snapshot')
  harness.setConversation([card, { kind: 'command', data: {
    kind: 'command', name: 'redo', args: ' 5 restore', commandId: 'f', seq: 12, time: 1700000000001,
    outcome: { kind: 'success', text: 'redo: restored 1, removed 0, skipped 0' },
  } }])
  assert.deepEqual([...harness.visibility.shadowedCommandKeys()], ['commandr', 'commandf'], 'a late restore command invalidates without a rewind')
  harness.publish(liveSession())
  assert.deepEqual([...harness.visibility.shadowedCommandKeys()], ['commandf'], 'window replacement removes obsolete shadows')
  t.diagnostic(`100 stable chat reads: node-table scans=${stable}`)
  assert.equal(stable, 1, 'unchanged chat snapshots must not be rescanned per reader')
})

test('a command settlement wakes the dock and hides only the call owning the exact replacement', options, () => {
  const events = retractedSession(liveSession())
  const { data, seq, time } = events.find(event => event.type === 'command/run')
  const sourceEventSeq = events.find(event => event.type === 'system/message').seq
  const harness = mount(events)
  const command = { kind: 'command', seq, time, name: data.name, args: data.args, commandId: data.commandId }
  const settled = { kind: 'success', sourceEventSeq }
  const node = (overrides) => ({ kind: 'command', data: { ...command, ...overrides } })
  const others = [
    node({ commandId: 'failed', outcome: { kind: 'error', text: 'refused' } }),
    node({ commandId: 'other-source', outcome: { kind: 'success', sourceEventSeq: sourceEventSeq - 1 } }),
    node({ commandId: 'other-target', args: ' 2', outcome: settled }),
    node({ commandId: 'no-run', args: null, name: null, outcome: settled }),
  ]
  harness.setConversation([...others, node({ outcome: null })])
  const keys = () => [...harness.visibility.shadowedCommandKeys()]
  assert.deepEqual(keys(), [], 'a replacement by itself does not prove the command succeeded')
  let observed
  const stop = harness.visibility.subscribeSuperseded(() => { observed = keys() })
  harness.setConversation([...others, node({ outcome: settled })])
  harness.source.append({ type: 'event', event: {
    type: 'command/done', seq: events.length, data: { commandId: data.commandId, ...settled },
  } })
  assert.deepEqual(observed, [`command${data.commandId}`], 'settlement refreshes the dock without depending on a DOM mutation')
  stop()
})

test('stream and unrelated log deltas do not materialize history, but retraction still does', options, t => {
  const harness = mount(liveSession())
  const { actions, visibility, source } = harness
  const before = source.entriesReads
  for (let frame = 0; frame < 100; frame += 1) {
    source.append({ type: 'transient', event: {
      type: 'assistant/live-chunk', seq: 7, data: { turn: 2, attemptId: 'attempt', chunk: { type: 'text', text: '.' } },
    } })
  }
  source.append({ type: 'event', event: { type: 'workspace/changes', seq: 7, data: { turn: 2 } } })
  source.settle({ type: 'event', event: { type: 'assistant/message', seq: 8, surfaceOp: 'append', data: { turn: 2 } } })
  const reads = source.entriesReads - before
  assert.equal(actions.fileChanges(5), 'changed', 'the action must still see the skipped workspace delta')
  harness.publish(retractedSession(liveSession()))
  assert.equal(visibility.hiddenTurns().includes(1), true, 'a real replace must refresh immediately')
  assert.deepEqual([...visibility.hiddenTurns()], [1, 3])
  t.diagnostic(`100 stream frames + log + settlement: plugin event-window reads/unwraps=${reads}`)
  assert.equal(reads, 0, 'irrelevant deltas must not force the lazy full window')
})

test('a rewound goal turn is reported as hidden although it has no user message', options, () => {
  const { actions, visibility } = mount(rewoundGoalSession())
  const turns = visibility.hiddenTurns()
  assert.equal(turns.includes(2), true, `turn 2 must leave the screen; got [${turns.join(',')}]`)
  assert.equal(turns.includes(1), true, 'turn 1 is rewound too')
  assert.equal(turns.includes(3), false, 'the turn carrying the new message stays')
})

test('an untouched goal turn is not hidden', options, () => {
  const events = rewoundGoalSession().filter(event => event.type !== 'system/message')
  const { actions, visibility } = mount(events)
  // The array comes from the plugin's own realm, so compare its contents.
  assert.equal(visibility.hiddenTurns().length, 0)
})

test('the reported session replays into the same answer', options, () => {
  // The real log, trimmed: turns 1..11, with the rewind that removed turns 1..10.
  const fixture = JSON.parse(readFileSync(
    fileURLToPath(new URL('./fixtures/reported-session.json', import.meta.url)), 'utf8',
  ))
  const { actions, visibility } = mount(fixture.events)
  const turns = [...visibility.hiddenTurns()]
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
  assert.equal(harness.visibility.hiddenTurns().includes(target), false, 'nothing has been retracted yet')

  // Reopen the Session: new Session, new window, retention republication.
  harness.rebind(base)
  // The retraction then lands as a live append on the *new* window.
  harness.publish(retractedSession(base))

  assert.equal(harness.visibility.hiddenTurns().includes(target), true, 'the retracted message must leave the conversation')
  assert.deepEqual([...harness.visibility.hiddenTurns()].sort((left, right) => left - right), [1, 3])
})

test('only changes to the running flag notify the message rows', options, t => {
  const harness = mount(liveSession())
  let notifications = 0
  const stop = harness.actions.subscribeRunning(() => { notifications += 1 })
  for (let frame = 0; frame < 100; frame += 1) harness.session.setRunning(false)
  const unchanged = notifications
  harness.session.setRunning(true)
  assert.equal(harness.actions.isRunning(), true)
  const started = notifications
  for (let frame = 0; frame < 100; frame += 1) harness.session.setRunning(true)
  harness.session.setRunning(false)
  assert.equal(harness.actions.isRunning(), false)
  const ended = notifications
  stop()
  t.diagnostic(`200 unchanged session publications: row notifications=${ended - 2}`)
  assert.equal(unchanged, 0)
  assert.equal(started, 1)
  assert.equal(ended, 2)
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
test('the plugin wires user-actions when declared and keeps turnTail + input.dock across supported hosts', options, () => {
  // With `conversation.chat.user-actions` declared, all three seats wire up
  // while `conversation.composer.dock` remains retired.
  const harness = mount(liveSession())
  assert.deepEqual(
    [...new Set(harness.slotNames)].sort(),
    ['conversation.chat.turnTail', 'conversation.chat.user-actions', 'conversation.input.dock'],
  )
  assert.equal(
    Object.hasOwn(harness.actions, 'message'),
    false,
    'the tail must resolve targets from the Chat index, not from a second id-to-seq event-window scan',
  )
})

test('a fresh session holding only metadata events does not warn about an unassembled Conversation', options, (t) => {
  const warnings = []
  t.mock.method(console, 'warn', (message) => { warnings.push(String(message)) })
  const harness = mount([
    { type: 'permission/preset', seq: 0, data: {} },
    { type: 'sandbox/mode', seq: 1, data: {} },
    { type: 'approval/policy', seq: 2, data: {} },
    { type: 'session/end-seed', seq: 3, data: {} },
  ])
  assert.deepEqual([...harness.visibility.shadowedCommandKeys()], [])
  assert.deepEqual(warnings, [], 'metadata-only sessions legitimately have zero Chat nodes')

  // Once a real conversation event exists while Chat still reports zero nodes,
  // the diagnostic still fires once.
  harness.publish([
    { type: 'permission/preset', seq: 0, data: {} },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
  ])
  assert.deepEqual([...harness.visibility.shadowedCommandKeys()], [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Conversation is not assembled/u)
})
