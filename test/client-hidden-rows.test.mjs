/**
 * DOM regression net for the seats the plugin owns: what a rewound Turn does to
 * the flow, and what each Turn-tail action does to the composer.
 *
 * Hiding: the reported session was rewound from its first message; the model
 * context lost every later Turn and the transcript kept showing them. Hiding
 * must not depend on a plugin-owned user row: a goal round renders no such row,
 * so a rewound goal Turn would otherwise have nothing to trigger its removal.
 *
 * Actions: the plugin appends one row per direct human message to
 * `conversation.chat.turnTail`, and the confirmation/recovery panel lives in
 * `conversation.input.dock`. `撤回` is an immediate, permanent retraction
 * performed by the Host command, and `重新生成` rewrites the same span through
 * the prompt path. The two share one block-level confirmation because both are
 * destructive, and the composer is only refilled after the Host says the
 * retraction landed — a refusal that still clobbered the composer would be the
 * worst outcome this UI can produce.
 *
 * This renders the **real seat components** into a real DOM shaped like the Chat
 * flow and input dock, then reads the marks and controls the components wrote.
 * Nothing of the plugin's own code is mocked; only the Host props it is handed
 * are.
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { en } from '../src/client/locales.ts'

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
 * One DOM realm shared by React and the plugin entry.
 *
 * react-dom reads the browser globals of the realm it was imported into, and the
 * plugin entry runs in its own realm, so both have to see the *same* document:
 * the entry is evaluated with this realm's globals, and react-dom is imported
 * afterwards with them installed.
 * @returns the realm, and a loader for the plugin entry bound to it.
 */
function realm() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://127.0.0.1/',
    pretendToBeVisual: true,
  })
  for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    const value = dom.window[name]
    if (value !== undefined) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  // Count observer constructions: the plugin's observer budget is a contract here.
  const observers = { made: 0 }
  class CountingObserver extends dom.window.MutationObserver {
    constructor(callback) {
      super(callback)
      observers.made += 1
    }
  }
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
    MutationObserver: CountingObserver,
    AbortController: dom.window.AbortController ?? globalThis.AbortController,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    crypto: dom.window.crypto,
    File: dom.window.File,
    btoa: dom.window.btoa,
  })
  return { dom, entry: module.exports, observers: () => observers.made }
}

const { createRoot } = await import('react-dom/client')
const act = react.act ?? (await import('react-dom/test-utils')).act

/**
 * A Chat flow holding one row per Turn, plus this plugin's row in the last one.
 * @param turns - Turn numbers the flow renders.
 * @returns the document, the flow element, and the anchor the row mounts into.
 */
function flow(turns) {
  const { dom, entry, observers } = realm()
  const document = dom.window.document
  // The conversation wrapper names the Session for every flow inside it, which
  // is how the visibility coordinator finds the flows it has to mark.
  const conversation = document.createElement('div')
  conversation.setAttribute('data-conversation-session', 'session-rewound')
  document.body.append(conversation)
  const flowElement = document.createElement('div')
  flowElement.setAttribute('data-slot', 'conversation.chat.flow')
  conversation.append(flowElement)
  let anchor = null
  for (const turn of turns) {
    const row = document.createElement('div')
    row.setAttribute('data-chat-turn', String(turn))
    row.setAttribute('data-chat-node-key', `node-${turn}`)
    flowElement.append(row)
    anchor = row
  }
  return { dom, document, flowElement, anchor, entry, observers }
}

/** The idle operation snapshot, identity-stable so useSyncExternalStore does not loop. */
const IDLE_OPERATIONS = { pending: undefined, busy: false, feedback: undefined, recovery: undefined }

/** Echo a dictionary key and its parameters, so tests assert keys and counts. */
function echoTranslate(key, params) {
  return params === undefined
    ? key
    : `${key}(${Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(',')})`
}

/**
 * One Chat snapshot holding the direct human messages of the Turn under test.
 *
 * The real Chat snapshot classifies steering, injected context and turn
 * triggers before the seat reads it; this double only offers the two members
 * `turnTargets` consumes, so a fixture can express every classification the
 * production seat relies on. `nodes` may be an array for the default Turn 11 or
 * a `Map<turn, nodes>` when a test needs two Turns at once.
 * @param nodes - `{ kind, visibility, data }` nodes in Turn order, or per-Turn.
 * @returns the snapshot face.
 */
function chatSnapshot(nodes, turn = 11) {
  const byTurn = nodes instanceof Map ? nodes : new Map([[turn, nodes]])
  const byKey = new Map()
  for (const [turn, turnNodes] of byTurn) {
    turnNodes.forEach((node, index) => byKey.set(`turn-${String(turn)}-node-${String(index)}`, { turn, node }))
  }
  return {
    locations: {
      getTurn: turn => [...byKey.entries()]
        .filter(([, entry]) => entry.turn === turn)
        .map(([key]) => key),
    },
    nodes: {
      get: key => byKey.get(key)?.node,
      values: () => [...byKey.values()].map(entry => entry.node),
    },
  }
}

/** Minimal SeatPresence double matching src/client/seat-arbitration.ts. */
function seatPresenceStore(initial = false) {
  const active = new Set()
  const listeners = new Set()
  const notify = () => { for (const listener of [...listeners]) listener() }
  if (initial) active.add({})
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isActive: () => active.size > 0,
    activate() {
      const token = {}
      const was = active.size > 0
      active.add(token)
      if (!was) notify()
      return () => {
        if (!active.delete(token)) return
        if (active.size === 0) notify()
      }
    },
    set(next) {
      const was = active.size > 0
      active.clear()
      if (next) active.add({})
      if (was !== (active.size > 0)) notify()
    },
  }
}

/**
 * The default target list: one answered Turn whose human message is seq 251.
 * A test overrides `chatNodes` to express several messages, a goal Turn, or a
 * steering/context node.
 */
const DEFAULT_CHAT_NODES = [{
  kind: 'user',
  visibility: 'visible',
  data: { messageId: 'msg-1', seq: 251, content: [{ type: 'text', text: 'a message the human sent' }] },
}]

/**
 * The props the Host hands one Turn-tail seat, plus the readers the separate
 * visibility seat needs.
 *
 * Both seats are mounted together because a real Session has both: the tail
 * actions inside a completed Turn, the coordinator in the input dock. Keeping
 * them apart is what proves the hiding no longer depends on an action row.
 */
function rowProps(overrides) {
  const nodes = overrides.chatNodes ?? DEFAULT_CHAT_NODES
  const turn = overrides.turn ?? { turn: 11 }
  return {
    // A completed Turn, and deliberately not the message: `seq` here is the
    // tail-closing seq and must never become a retraction target.
    turn,
    seq: 9999,
    openFile: () => {},
    t: echoTranslate,
    inputActions: { setDraft() {}, addAttachments: () => true },
    useInput: (selector) => selector({ draft: '', attachmentIds: [], draftRev: 0, phase: 'plain' }),
    useChat: (selector) => selector(chatSnapshot(nodes, turn.turn)),
    operations: {
      subscribe: () => () => {},
      snapshot: () => IDLE_OPERATIONS,
    },
    seatPresence: seatPresenceStore(false),
    openAction: () => {},
    run: async () => {},
    cancel: () => {},
    dismiss: () => {},
    laterTurns: () => 0,
    subscribeRunning: () => () => {},
    isRunning: () => false,
    fileChanges: () => 'none',
    sessionId: 'session-rewound',
    subscribeSuperseded: () => () => {},
    supersededRevision: () => 0,
    shadowedCommandKeys: () => [],
    hiddenTurns: () => [],
    ...overrides,
  }
}

/**
 * The props the visibility seat is given, taken from the same fixture.
 * @param overrides - reader overrides.
 * @returns the injected visibility face.
 */
function visibilityProps(overrides) {
  const props = rowProps(overrides)
  return {
    sessionId: props.sessionId,
    subscribeSuperseded: props.subscribeSuperseded,
    supersededRevision: props.supersededRevision,
    hiddenTurns: props.hiddenTurns,
    shadowedCommandKeys: props.shadowedCommandKeys,
  }
}

/** Render both seats into the flow's last Turn and flush their effects. */
async function renderRow(target, overrides) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { RedoTurnTail, RedoVisibility } = target.entry
  const props = rowProps(overrides)
  const visibility = {
    sessionId: props.sessionId,
    subscribeSuperseded: props.subscribeSuperseded,
    supersededRevision: props.supersededRevision,
    hiddenTurns: props.hiddenTurns,
    shadowedCommandKeys: props.shadowedCommandKeys,
  }
  const root = createRoot(target.anchor)
  await act(async () => {
    root.render(react.createElement(react.Fragment, null,
      react.createElement(RedoVisibility, visibility),
      react.createElement(RedoTurnTail, props)))
  })
  return root
}
/** Whether the flow's row for `turn` is marked hidden. */
function hidden(target, turn) {
  return target.flowElement.querySelector(`[data-chat-turn="${String(turn)}"]`)
    ?.hasAttribute('data-dsh-redo-hidden') === true
}

/** One of the two icon buttons, found by the label the seat gave it. */
function actionButton(target, label) {
  return target.document.querySelector(`.dsh-redo-action[aria-label="${label}"]`)
}

/** One button of the inline confirmation, found by its visible text. */
function confirmButton(target, label) {
  return [...target.document.querySelectorAll('[data-dsh-redo-confirm] button, .dsh-redo-panel button')]
    .find(node => node.textContent === label)
}

/** The visible labels of the inline confirmation, in DOM order. */
function confirmLabels(target) {
  return [...target.document.querySelectorAll('[data-dsh-redo-confirm] button, .dsh-redo-panel button')]
    .map(node => node.textContent)
}
/** Fire a real click in this realm and let React flush the resulting render. */
async function press(target, node) {
  assert.ok(node !== undefined && node !== null, 'the button must be on screen before it is clicked')
  await act(async () => {
    node.dispatchEvent(new target.dom.window.MouseEvent('click', { bubbles: true }))
  })
}

/** Fire a click that starts an async action, then let its microtasks settle. */
async function pressAndSettle(target, node) {
  assert.ok(node !== undefined && node !== null, 'the button must be on screen before it is clicked')
  await act(async () => {
    node.dispatchEvent(new target.dom.window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

const options = { timeout: 60_000 }

// ---------------------------------------------------------------------------
// Hiding: the single effect that takes rewound Turns off the screen
// ---------------------------------------------------------------------------

test('a rewound goal turn leaves the screen although it renders no row of this plugin', options, async () => {
  const target = flow([1, 2, 3, 11])
  // Turn 2 is a goal round: no `user` cell of this plugin's renders inside it.
  const root = await renderRow(target, { hiddenTurns: () => [1, 2, 3] })

  assert.equal(hidden(target, 1), true, 'turn 1 was rewound')
  assert.equal(hidden(target, 2), true, 'the goal round was rewound')
  assert.equal(hidden(target, 3), true, 'turn 3 was rewound')
  assert.equal(hidden(target, 11), false, 'the turn carrying the new message stays')

  await act(async () => { root.unmount() })
})

test('a turn that was not rewound stays on screen', options, async () => {
  const target = flow([1, 2, 11])
  const root = await renderRow(target, { hiddenTurns: () => [] })

  assert.equal(hidden(target, 1), false)
  assert.equal(hidden(target, 2), false)
  assert.equal(hidden(target, 11), false)

  await act(async () => { root.unmount() })
})

test('a row that lands in a rewound turn after the first pass is hidden too', options, async () => {
  // The usage tail of a Turn is appended once the Turn closes, and the flow can
  // rebuild rows later, so a one-shot pass would leave it on screen.
  const target = flow([2, 11])
  const root = await renderRow(target, { hiddenTurns: () => [2] })
  assert.equal(hidden(target, 2), true)

  const late = target.document.createElement('div')
  late.setAttribute('data-chat-turn', '2')
  late.setAttribute('data-chat-node-key', 'node-2-tail')
  await act(async () => {
    target.flowElement.append(late)
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.equal(late.hasAttribute('data-dsh-redo-hidden'), true, 'the late row of a rewound turn must leave')

  await act(async () => { root.unmount() })
})

test('a rewind landing after the first render hides the turns it reached', options, async () => {
  const target = flow([2, 11])
  let turns = []
  let revision = 0
  const listeners = new Set()
  const root = await renderRow(target, {
    hiddenTurns: () => turns,
    supersededRevision: () => revision,
    subscribeSuperseded: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  assert.equal(hidden(target, 2), false, 'nothing is rewound yet')

  await act(async () => {
    turns = [2]
    revision += 1
    for (const listener of listeners) listener()
  })

  assert.equal(hidden(target, 2), true, 'the rewind must reach the DOM without a reload')
  assert.equal(hidden(target, 11), false)

  await act(async () => { root.unmount() })
})

test('a hidden turn comes back when the plugin unmounts', options, async () => {
  const target = flow([2, 11])
  const root = await renderRow(target, { hiddenTurns: () => [2] })
  assert.equal(hidden(target, 2), true)

  await act(async () => { root.unmount() })

  assert.equal(hidden(target, 2), false, 'the plugin must not leave marks behind')
})

test('one row unmounting does not bring back a turn another row still hides', options, async () => {
  // Every user row in the flow runs this effect, so a row that leaves must not
  // un-hide a Turn its sibling is still responsible for.
  const target = flow([2, 11])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { RedoVisibility } = target.entry
  const props = visibilityProps({ hiddenTurns: () => [2] })
  const first = createRoot(target.anchor)
  const secondAnchor = target.document.createElement('div')
  secondAnchor.setAttribute('data-chat-turn', '11')
  target.flowElement.append(secondAnchor)
  const second = createRoot(secondAnchor)
  await act(async () => {
    first.render(react.createElement(RedoVisibility, props))
    second.render(react.createElement(RedoVisibility, props))
  })
  assert.equal(hidden(target, 2), true)

  await act(async () => { first.unmount() })

  assert.equal(hidden(target, 2), true, 'the surviving row still hides the rewound turn')
  assert.equal(hidden(target, 11), false)

  await act(async () => { second.unmount() })
  assert.equal(hidden(target, 2), false, 'the last row leaving clears the mark')
})

test('a shared flow handles late turns and command cards without rescanning per mounted row', options, async t => {
  const { dom, document, flowElement, anchor, entry } = flow([2, 3, 11])
  const mark = 'data-dsh-redo-hidden'
  const card = document.createElement('div')
  card.dataset.chatNodeKey = 'scope:command-first'
  flowElement.append(card)
  const pending = document.createElement('div')
  pending.dataset.chatNodeKey = 'scope:command-pending'
  pending.dataset.chatFlowKind = 'command'
  pending.dataset.chatTurn = '2'
  flowElement.append(pending)

  // Count actual DOM operations, not elapsed time. StrictMode replays the
  // initial setup/cleanup, so count *live* observers rather than constructors.
  const active = new Set()
  const proto = dom.window.MutationObserver.prototype
  const { observe, disconnect } = proto
  t.mock.method(proto, 'observe', function (element, ...args) {
    if (element === flowElement) active.add(this)
    return observe.call(this, element, ...args)
  })
  t.mock.method(proto, 'disconnect', function () {
    active.delete(this)
    return disconnect.call(this)
  })
  const queries = t.mock.method(flowElement, 'querySelectorAll')
  let keys = ['command-first']
  const props = visibilityProps({ hiddenTurns: () => [2, 3], shadowedCommandKeys: () => keys })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(anchor)
  const render = count => root.render(react.createElement(react.StrictMode, null,
    Array.from({ length: count }, (_, key) => react.createElement(entry.RedoVisibility, { ...props, key }))))
  await act(async () => { render(8) })
  const live = active.size
  const startup = queries.mock.callCount()
  assert.equal(card.hasAttribute(mark), true)

  // A restore-only command lands without changing the rewind revision. Its
  // wrapper and a late usage row can arrive together inside an added subtree.
  const page = document.createElement('section')
  const usage = document.createElement('div')
  usage.dataset.chatTurn = '3'
  const late = document.createElement('div')
  late.dataset.chatNodeKey = 'scope:command-late'
  page.append(usage, late)
  keys = [...keys, 'command-late']
  await act(async () => { flowElement.append(page) })
  assert.equal(usage.hasAttribute(mark), true)
  assert.equal(late.hasAttribute(mark), true)
  const afterPage = queries.mock.callCount()
  await act(async () => { anchor.append(document.createTextNode('streaming')) })
  const streaming = queries.mock.callCount() - afterPage
  t.diagnostic(`8 rows: live observers=${live}, full-flow queries: mount=${startup}, late page=${afterPage - startup}, stream=${streaming}`)

  // A command's verdict can change while its already-mounted card only gets a
  // text result, with neither a new element nor a rewind revision publication.
  assert.equal(pending.hasAttribute(mark), false)
  keys = [...keys, 'command-pending']
  await act(async () => { pending.append(document.createTextNode('restored')) })
  assert.equal(pending.hasAttribute(mark), true)

  await act(async () => { render(1) })
  assert.equal(card.hasAttribute(mark), true)
  assert.equal(usage.hasAttribute(mark), true)
  await act(async () => { root.unmount() })
  assert.equal(active.size, 0)
  for (const item of [card, usage, late, pending]) assert.equal(item.hasAttribute(mark), false)
  assert.equal(live, 1)
  assert.ok(startup <= 2, 'at most one full-flow pass per StrictMode setup')
  assert.ok(afterPage - startup <= 1, 'a new command may invalidate the command selection once')
  assert.equal(streaming, 0, 'an unrelated text insertion does not rescan the flow')
})

test('moving a hidden row between retained flows preserves the destination claim', options, async () => {
  const target = flow([2, 11])
  const { document, flowElement, entry } = target
  const otherFlow = document.createElement('div')
  otherFlow.setAttribute('data-slot', 'conversation.chat.flow')
  const otherAnchor = document.createElement('div')
  otherFlow.append(otherAnchor)
  const otherConversation = document.createElement('div')
  otherConversation.setAttribute('data-conversation-session', 'session-rewound')
  otherConversation.append(otherFlow)
  document.body.append(otherConversation)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const otherRoot = createRoot(otherAnchor)
  const root = createRoot(target.anchor)
  const props = visibilityProps({ hiddenTurns: () => [2] })
  try {
    await act(async () => { otherRoot.render(react.createElement(entry.RedoVisibility, props)) })
    await act(async () => { root.render(react.createElement(entry.RedoVisibility, props)) })
    const moved = flowElement.querySelector('[data-chat-turn="2"]')
    assert.equal(moved.hasAttribute('data-dsh-redo-hidden'), true)
    await act(async () => {
      // Queue the destination observer first, then move the existing row.
      otherAnchor.append(document.createTextNode('new result'))
      otherFlow.append(moved)
    })
    assert.equal(moved.hasAttribute('data-dsh-redo-hidden'), true, 'the old flow must not clear the new flow\'s claim')
    await act(async () => { root.unmount() })
    assert.equal(moved.hasAttribute('data-dsh-redo-hidden'), true)
    await act(async () => { otherRoot.unmount() })
    assert.equal(moved.hasAttribute('data-dsh-redo-hidden'), false)
  } finally {
    await act(async () => { root.unmount(); otherRoot.unmount() })
  }
})

// ---------------------------------------------------------------------------
// Actions: two compact controls in the official row, one block-level panel
// ---------------------------------------------------------------------------

/** A minimal external store, the shape the injected operation feed exposes. */
function operationStore() {
  let state = { pending: undefined, busy: false, feedback: undefined, recovery: undefined }
  const listeners = new Set()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => state,
    set(patch) {
      state = { ...state, ...patch }
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Mount the real Turn-tail actions and the real input-dock panel over one shared store.
 * @param target - the flow fixture.
 * @param overrides - row props, plus optional `panel`, `inputActions`, `useInput`.
 * @returns both roots, the store, and every boundary call the components made.
 */
async function actionHarness(target, overrides = {}) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const store = operationStore()
  const opened = []
  const runs = []
  const adopted = []
  let cancelled = 0
  let discarded = 0
  let dismissed = 0
  const run = async (mode) => { runs.push(mode) }
  const cancel = () => { cancelled += 1; store.set({ pending: undefined }) }
  const dismiss = () => { dismissed += 1; store.set({ feedback: undefined }) }
  const row = {
    ...rowProps(overrides),
    operations: { subscribe: store.subscribe, snapshot: store.snapshot },
    openAction: (action, instant) => {
      opened.push({ action, instant })
      // Production opens the confirmation immediately and only the one-click
      // retry starts without one.
      if (!instant) store.set({ pending: action })
    },
    run,
    cancel,
    dismiss,
  }
  // The dock lives beside the flow, inside the conversation wrapper, exactly
  // where the shipped input dock renders.
  const dock = target.document.createElement('div')
  dock.setAttribute('data-input-dock', '')
  target.document.querySelector('[data-conversation-session]').append(dock)
  const panel = {
    t: row.t,
    inputActions: overrides.inputActions ?? row.inputActions,
    useInput: overrides.useInput ?? row.useInput,
    operations: { subscribe: store.subscribe, snapshot: store.snapshot },
    run,
    cancel,
    adopt: (actions) => { adopted.push(actions); store.set({ recovery: undefined }) },
    discard: () => { discarded += 1; store.set({ recovery: undefined }) },
    dismiss,
    ...(overrides.panel ?? {}),
  }
  const rowRoot = createRoot(target.anchor)
  const panelRoot = createRoot(dock)
  await act(async () => {
    rowRoot.render(react.createElement(target.entry.RedoTurnTail, row))
    panelRoot.render(react.createElement(target.entry.RedoOperationPanel, panel))
  })
  return {
    store, opened, runs, adopted, row, panel, rowRoot, panelRoot, target, dock,
    get cancelled() { return cancelled },
    get discarded() { return discarded },
    get dismissed() { return dismissed },
    async update(patch) { await act(async () => { store.set(patch) }) },
    async unmount() {
      await act(async () => {
        rowRoot.unmount()
        panelRoot.unmount()
      })
    },
  }
}

/** The confirmation's primary copy line. */
function panelText(target) {
  return target.document.querySelector('.dsh-redo-panel-text')?.textContent
}

/** The compact meta notes in the panel header, stripped of separators. */
function panelNotes(target) {
  return [...target.document.querySelectorAll('.dsh-redo-panel-note')]
    .map(node => node.textContent.replace(/^\s*·\s*/u, ''))
}

/** Tool-name chips shown inline in the confirmation body, in display order. */
function inlineToolNames(target) {
  return [...target.document.querySelectorAll('.dsh-redo-tool-names .dsh-redo-tool-name')]
    .map(node => node.textContent)
}

/** Tool-name chips behind the native "all tools" disclosure, in display order. */
function allToolNames(target) {
  return [...target.document.querySelectorAll('.dsh-redo-tool-list .dsh-redo-tool-name')]
    .map(node => node.textContent)
}

test('a completed Turn with one message renders compact actions without repeating the message text', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  assert.deepEqual(
    [...harness.target.anchor.querySelectorAll('.dsh-redo-action')].map(node => node.getAttribute('aria-label')),
    ['action.retry', 'action.retract'],
  )
  assert.equal(
    harness.target.anchor.querySelector('.dsh-redo-tail-quote'),
    null,
    'a single-message Turn does not repeat the prompt right under its own reply',
  )
  assert.equal(harness.target.anchor.querySelector('.dsh-redo-panel'), null, 'the confirmation is not inside the Turn tail')
  assert.equal(harness.target.document.querySelector('[data-input-dock] .dsh-redo-panel'), null, 'nothing is open yet')

  await harness.unmount()
})

test('official copy and a third-party action survive beside the Turn-tail controls', options, async () => {
  const target = flow([11])
  // The official user row owns the bubble, the clock, the copy button and any
  // other plugin's action. The tail seat is a separate element, so mounting it
  // must not replace or hide anything in that row.
  const official = target.document.createElement('div')
  const copy = target.document.createElement('button')
  copy.setAttribute('data-official-copy', '')
  const thirdParty = target.document.createElement('button')
  thirdParty.setAttribute('data-third-party', '')
  official.append(copy, thirdParty)
  target.document.querySelector('[data-conversation-session]').append(official)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const seat = target.document.createElement('div')
  target.anchor.append(seat)
  const root = createRoot(seat)
  await act(async () => {
    root.render(react.createElement(target.entry.RedoTurnTail, rowProps({
      operations: { subscribe: () => () => {}, snapshot: () => IDLE_OPERATIONS },
    })))
  })

  assert.notEqual(official.querySelector('[data-official-copy]'), null, 'the host copy button is untouched')
  assert.notEqual(official.querySelector('[data-third-party]'), null, 'another plugin\'s action is untouched')
  assert.equal(official.querySelectorAll('.dsh-redo-action').length, 0, 'redo renders nothing into the official user row')
  assert.equal(seat.querySelectorAll('.dsh-redo-action').length, 2, 'the tail adds two controls')

  await act(async () => { root.unmount() })
})

test('one Turn with two direct messages lists both and each action names its own seq', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, {
    chatNodes: [
      {
        kind: 'user',
        visibility: 'visible',
        data: { messageId: 'msg-1', seq: 251, content: [{ type: 'text', text: 'first question' }] },
      },
      {
        kind: 'user',
        visibility: 'visible',
        data: { messageId: 'msg-2', seq: 260, content: [{ type: 'text', text: 'second question' }] },
      },
    ],
  })
  const rows = [...target.anchor.querySelectorAll('[data-dsh-redo-target]')]
  assert.deepEqual(
    rows.map(row => row.querySelector('.dsh-redo-tail-quote')?.textContent),
    ['1first question', '2second question'],
    'both messages are listed with their own summary; neither is collapsed into "the last one"',
  )

  // Each row's buttons carry their own target, so acting on one message cannot
  // silently retract another. The first click is the instant regenerate path,
  // which does not open a confirmation; the second opens one afterwards.
  await press(target, rows[0].querySelector('.dsh-redo-action[aria-label="action.retry"]'))
  assert.equal(harness.opened.at(-1).action.messageId, 'msg-1')
  assert.equal(harness.opened.at(-1).action.target, 251)

  await press(target, rows[1].querySelector('.dsh-redo-action[aria-label="action.retract"]'))
  assert.equal(harness.opened.at(-1).action.messageId, 'msg-2')
  assert.equal(harness.opened.at(-1).action.target, 260)

  await harness.unmount()
})

test('the Turn tail closing seq is never used as a retraction target', options, async () => {
  const target = flow([11])
  // `seq` is what the host closes the Turn with; the human message is seq 251.
  const harness = await actionHarness(target, { seq: 9999 })

  await press(target, actionButton(target, 'action.retract'))

  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].action.target, 251, 'the target comes from the human message, not from the tail owner')
  assert.notEqual(harness.opened[0].action.target, 9999)

  await harness.unmount()
})

test('a goal Turn with no direct human message renders nothing', options, async () => {
  const target = flow([11])
  // A goal round is a Turn with a goal-source message and no direct human node.
  const harness = await actionHarness(target, { chatNodes: [] })

  assert.equal(target.anchor.querySelector('.dsh-redo-tail'), null)
  assert.equal(target.anchor.querySelectorAll('.dsh-redo-action').length, 0)
  assert.equal(harness.opened.length, 0)

  await harness.unmount()
})

test('steering, injected context, hidden and synthetic nodes are not targets', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, {
    chatNodes: [
      { kind: 'context', visibility: 'visible', data: { seq: 240, content: [{ type: 'text', text: 'skill catalog' }] } },
      { kind: 'steering', visibility: 'visible', data: { messageId: 'steer-1', seq: 252, content: [{ type: 'text', text: 'steer' }] } },
      { kind: 'user', visibility: 'visible', data: { messageId: 'msg-1', seq: 251, content: [{ type: 'text', text: 'the real question' }] } },
      { kind: 'user', visibility: 'hidden', data: { messageId: 'old-1', seq: 230, content: [{ type: 'text', text: 'retracted' }] } },
      { kind: 'user', visibility: 'visible', data: { seq: 241, content: [{ type: 'text', text: 'synthetic without id' }] } },
    ],
  })
  const rows = [...target.anchor.querySelectorAll('[data-dsh-redo-target]')]
  assert.deepEqual(rows.map(row => row.getAttribute('data-dsh-redo-target')), ['msg-1'])

  await press(target, actionButton(target, 'action.retract'))
  assert.equal(harness.opened[0].action.target, 251)

  await harness.unmount()
})

test('the tail reads the Turn it was given, not a fixed location', options, async () => {
  const target = flow([2, 11])
  // Both Turns hold a human message; only the owner Turn's node may be listed.
  const harness = await actionHarness(target, {
    turn: { turn: 2 },
    chatNodes: new Map([
      [2, [{
        kind: 'user',
        visibility: 'visible',
        data: { messageId: 'msg-2', seq: 260, content: [{ type: 'text', text: 'the turn two message' }] },
      }]],
      [11, [{
        kind: 'user',
        visibility: 'visible',
        data: { messageId: 'msg-11', seq: 251, content: [{ type: 'text', text: 'the turn eleven message' }] },
      }]],
    ]),
  })
  const rows = [...target.anchor.querySelectorAll('[data-dsh-redo-target]')]
  assert.deepEqual(rows.map(row => row.getAttribute('data-dsh-redo-target')), ['msg-2'])

  await press(target, actionButton(target, 'action.retract'))
  assert.equal(harness.opened[0].action.target, 260)
  assert.equal(harness.opened[0].action.text, 'the turn two message')

  await harness.unmount()
})

test('撤回 opens an anchored confirmation popover next to the clicked button and leaves input.dock clean', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, { laterTurns: () => 0 })

  const focusCalls = []
  const originalFocus = target.dom.window.HTMLElement.prototype.focus
  target.dom.window.HTMLElement.prototype.focus = function (opts) {
    focusCalls.push(opts)
    return originalFocus.call(this, opts)
  }
  try {
    const retractBtn = actionButton(target, 'action.retract')
    retractBtn.getBoundingClientRect = () => ({ top: 140, right: 1780, bottom: 168, left: 1752, width: 28, height: 28 })
    Object.defineProperty(target.dom.window, 'innerWidth', { value: 1848, configurable: true })
    Object.defineProperty(target.dom.window, 'innerHeight', { value: 1163, configurable: true })
    await press(target, retractBtn)

    assert.equal(harness.opened.length, 1)
    assert.equal(harness.opened[0].instant, false, 'a permanent retraction always asks')
    assert.equal(harness.opened[0].action.target, 251)
    assert.equal(harness.opened[0].action.anchor, retractBtn)
    assert.equal(panelText(target), 'confirm.retractLatest')
    assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])
    const popover = target.document.querySelector('[data-dsh-redo-popover]')
    assert.notEqual(popover, null, 'confirmation renders as an anchored popover')
    assert.equal(popover.getAttribute('role'), 'dialog')
    assert.equal(popover.getAttribute('data-align'), 'end', 'top-right trigger right-aligns popover')
    assert.equal(popover.getAttribute('data-side'), 'bottom', 'opens directly beneath trigger')
    assert.equal(popover.style.top, '174px')
    assert.equal(popover.querySelector('.dsh-redo-panel-quote'), null, 'anchored popover omits redundant quote')
    assert.equal(target.anchor.querySelector('.dsh-redo-panel') === null, true, 'no duplicate inline panel inside turnTail')
    assert.equal(harness.dock.querySelector('.dsh-redo-panel'), null, 'dock stays empty while anchored popover owns confirmation')
    assert.ok(
      focusCalls.some(opts => opts?.preventScroll === true),
      'opening confirmation focuses without scrolling the transcript',
    )
  } finally {
    target.dom.window.HTMLElement.prototype.focus = originalFocus
    await harness.unmount()
  }
})

test('confirmation falls back to input.dock with a one-line target quote when no trigger anchor is connected', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)
  await harness.update({
    pending: {
      kind: 'retract', messageId: 'msg-1', target: 251, text: 'a message the human sent', images: [],
      laterTurns: 0, fileChanges: 'none', composerEmpty: true, draftRev: 0, attachmentIds: [],
    },
  })
  assert.equal(target.document.querySelector('[data-dsh-redo-popover]'), null)
  assert.notEqual(harness.dock.querySelector('.dsh-redo-panel'), null, 'falls back to sticky input dock')
  assert.equal(
    harness.dock.querySelector('.dsh-redo-panel-quote')?.textContent,
    'a message the human sent',
    'unanchored dock fallback names the target message with a one-line excerpt',
  )
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])
  await harness.unmount()
})

test('clicking outside the anchored popover or clicking the active trigger again closes it', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  const retractBtn = actionButton(target, 'action.retract')
  await press(target, retractBtn)
  assert.notEqual(target.document.querySelector('[data-dsh-redo-popover]'), null)
  assert.equal(retractBtn.getAttribute('aria-expanded'), 'true')

  // Clicking the active trigger button again toggles the popover closed.
  await press(target, retractBtn)
  assert.equal(harness.cancelled, 1)
  assert.equal(target.document.querySelector('[data-dsh-redo-popover]'), null)

  // Reopen, then pointerdown outside closes immediately.
  await press(target, retractBtn)
  assert.notEqual(target.document.querySelector('[data-dsh-redo-popover]'), null)
  await act(async () => {
    target.document.body.dispatchEvent(new target.dom.window.Event('pointerdown', { bubbles: true }))
  })
  assert.equal(harness.cancelled, 2)
  assert.equal(target.document.querySelector('[data-dsh-redo-popover]'), null)

  await harness.unmount()
})

test('a retraction of a middle message names how many turns it takes with it', options, async () => {
  const target = flow([2, 3, 11])
  const harness = await actionHarness(target, { laterTurns: () => 2 })

  await press(target, actionButton(target, 'action.retract'))

  assert.equal(panelText(target), 'confirm.retractText(count=2)')
  assert.deepEqual(panelNotes(target), [])

  await harness.unmount()
})

test('all outcomes — restore counts, pre-commit refusals and post-commit errors — surface in the unified input dock with localized refusals', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({
    pending: undefined,
    feedback: { tone: 'status', counts: { restored: 1, removed: 0, skipped: 0 }, messageId: 'msg-1' },
  })
  assert.equal(target.anchor.querySelector('.dsh-redo-panel-result') === null, true)
  assert.equal(harness.dock.querySelector('.dsh-redo-panel-result') !== null, true)

  // Known Host refusal text is localized through `t` rather than dumped in English.
  await harness.update({
    pending: undefined,
    feedback: {
      tone: 'error',
      failure: {
        ok: false,
        code: 'rejected',
        message: 'redo: cannot prove a complete file snapshot range for turn 1 (turn 1 ran bash, whose file changes this store cannot see; those changes (terminal commands included) cannot be restored); the conversation was left unchanged and no file was written',
      },
      messageId: 'msg-1',
    },
  })
  assert.equal(target.anchor.querySelector('.dsh-redo-panel-error') === null, true)
  assert.equal(
    harness.dock.querySelector('.dsh-redo-panel-error .dsh-redo-panel-status-text')?.textContent,
    'error.refusal.opaqueTool(tools=bash)',
  )

  // Unrecognized Host text passes through verbatim.
  await harness.update({
    pending: undefined,
    feedback: { tone: 'error', failure: { ok: false, code: 'rejected', message: 'not admitted', committed: true } },
  })
  assert.equal(
    harness.dock.querySelector('.dsh-redo-panel-error .dsh-redo-panel-status-text')?.textContent,
    'not admitted',
  )

  await harness.unmount()
})

test('checking state does not flash red file buttons before C2 evidence arrives', options, async () => {
  const target = flow([2, 11])
  const harness = await actionHarness(target, { laterTurns: () => 1, fileChanges: () => 'changed' })

  await press(target, actionButton(target, 'action.retract'))

  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsChecking'])

  // Once C2 answers `available`, all three choices appear cleanly.
  await harness.update({ evidence: { state: 'available', candidates: 2, integrity: { kind: 'complete' } } })
  assert.deepEqual(confirmLabels(target), [
    'restore.onlyFiles', 'confirm.cancel', 'confirm.retractOnly', 'confirm.retractAndRestore',
  ])
  assert.deepEqual(panelNotes(target), ['confirm.snapshots(count=2)'])

  await harness.unmount()
})

test('the confirmation panel shows index-derived path previews behind a disclosure', options, async () => {
  const target = flow([2, 11])
  const harness = await actionHarness(target, { laterTurns: () => 1, fileChanges: () => 'changed' })

  await press(target, actionButton(target, 'action.retract'))
  await harness.update({
    evidence: {
      state: 'partial',
      candidates: 2,
      integrity: { kind: 'unknown', detail: 'turn 2 ran bash' },
      detail: 'turn 2 ran bash',
      paths: [
        { path: '/work/keep.txt', outcome: 'restore' },
        { path: '/work/created.txt', outcome: 'remove' },
        { path: '/work/legacy.txt', outcome: 'unverified' },
        { path: '/remote/app.txt', outcome: 'blocked', reason: 'exec-host' },
      ],
    },
  })

  assert.equal(
    target.document.querySelector('.dsh-redo-path-block .dsh-redo-panel-meta')?.textContent,
    'confirm.pathsSummary(restore=1,remove=1,unverified=1,blocked=1)',
  )
  const details = target.document.querySelector('.dsh-redo-path-details')
  assert.ok(details !== null)
  assert.equal(details.querySelector('summary')?.textContent, 'confirm.showPaths(count=4)')
  assert.deepEqual(
    [...details.querySelectorAll('.dsh-redo-path-group-title')].map(node => node.textContent),
    [
      'confirm.pathsRestore(count=1)',
      'confirm.pathsRemove(count=1)',
      'confirm.pathsUnverified(count=1)',
      'confirm.pathsBlocked(count=1)',
    ],
  )
  assert.deepEqual(
    [...details.querySelectorAll('.dsh-redo-path')].map(node => node.textContent),
    ['/work/keep.txt', '/work/created.txt', '/work/legacy.txt', '/remote/app.txt'],
  )
  assert.equal(details.querySelector('.dsh-redo-path-review')?.textContent, 'confirm.pathsReview')
  assert.equal(details.open, false, 'the full path list stays behind the native disclosure')

  await harness.unmount()
})

test('unknown C2 evidence keeps restore buttons for submit-time Host verification', options, async () => {
  const target = flow([2, 11])
  const harness = await actionHarness(target, { laterTurns: () => 1, fileChanges: () => 'unknown' })

  await press(target, actionButton(target, 'action.retract'))
  await harness.update({ evidence: { state: 'unknown', candidates: 0, integrity: { kind: 'unknown', detail: 'ACL denied' } } })

  assert.deepEqual(confirmLabels(target), [
    'restore.onlyFiles', 'confirm.cancel', 'confirm.retractOnly', 'confirm.retractAndRestore',
  ])
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsUnknown'])

  await harness.unmount()
})

test('a span that provably ran no tool keeps the one-click regenerate', options, async () => {
  const target = flow([2, 11])
  const harness = await actionHarness(target, {
    laterTurns: () => 0,
    fileChanges: () => 'none',
  })

  await press(target, actionButton(target, 'action.retry'))

  assert.equal(harness.opened.length, 1)
  assert.equal(harness.opened[0].instant, true, 'nothing is in flight to lose, so there is nothing to confirm')
  assert.equal(target.document.querySelector('.dsh-redo-panel'), null)
  assert.equal(harness.runs.length, 0, 'the decision belongs to the injected action, not the row')

  await harness.unmount()
})

test('a non-empty composer is named as replaced before a retraction refills it', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, {
    useInput: (selector) => selector({ draft: 'half-typed question', attachmentIds: [] }),
  })

  await press(target, actionButton(target, 'action.retract'))

  assert.deepEqual(panelNotes(target), ['confirm.retractReplace'])

  await harness.unmount()
})

test('each confirmation button asks the operation layer for its own mode', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, { fileChanges: () => 'changed' })

  await press(target, actionButton(target, 'action.retract'))
  await harness.update({ evidence: { state: 'available', candidates: 1, integrity: { kind: 'complete' } } })
  await pressAndSettle(target, confirmButton(target, 'confirm.retractOnly'))
  await pressAndSettle(target, confirmButton(target, 'confirm.retractAndRestore'))
  await pressAndSettle(target, confirmButton(target, 'restore.onlyFiles'))
  assert.deepEqual(harness.runs, ['retract', 'retract-restore', 'restore'])

  await harness.unmount()
})

test('重新生成 confirms with its own modes when later turns would leave', options, async () => {
  const target = flow([2, 11])
  const harness = await actionHarness(target, { laterTurns: () => 3, fileChanges: () => 'changed' })

  await press(target, actionButton(target, 'action.retry'))
  await harness.update({ evidence: { state: 'available', candidates: 2, integrity: { kind: 'complete' } } })
  assert.equal(panelText(target), 'confirm.retryText(count=3)')
  assert.deepEqual(confirmLabels(target), [
    'restore.onlyFiles', 'confirm.cancel', 'confirm.retryOnly', 'confirm.retryAndRestore',
  ])

  await pressAndSettle(target, confirmButton(target, 'confirm.retryAndRestore'))
  await pressAndSettle(target, confirmButton(target, 'confirm.retryOnly'))
  assert.deepEqual(harness.runs, ['retry-restore', 'retry'])

  await harness.unmount()
})

test('a busy operation disables every confirmation control and stays visible', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, { fileChanges: () => 'changed' })

  await press(target, actionButton(target, 'action.retract'))
  await harness.update({ busy: true, evidence: { state: 'available', candidates: 1, integrity: { kind: 'complete' } } })

  const panel = target.document.querySelector('[data-dsh-redo-confirm]')
  assert.equal(panel.getAttribute('aria-busy'), 'true')
  for (const button of panel.querySelectorAll('button')) {
    // Cancel stays available so a stuck panel is never a trap; the destructive
    // choices are refused while one is already running.
    if (button.textContent === 'confirm.cancel') continue
    assert.equal(button.disabled, true, `${button.textContent} must be disabled while busy`)
  }
  // The Turn-tail actions keep their own busy signal, which is what shows the
  // action is still running while the block panel states the same thing.
  for (const button of target.anchor.querySelectorAll('.dsh-redo-action')) {
    assert.equal(button.hasAttribute('data-action-ongoing'), true)
    assert.equal(button.disabled, true)
  }

  await harness.unmount()
})

test('Escape cancels the open confirmation', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  const retractBtn = actionButton(target, 'action.retract')
  await press(target, retractBtn)
  const panel = target.document.querySelector('[data-dsh-redo-confirm]')
  await act(async () => {
    panel.dispatchEvent(new target.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  assert.equal(harness.cancelled, 1)
  assert.equal(target.document.querySelector('[data-dsh-redo-confirm]'), null)
  assert.equal(target.document.activeElement, retractBtn, 'Escape returns focus to the trigger button')

  await harness.unmount()
})

test('the panel keeps a block-level placeholder while an action runs', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({ pending: undefined, feedback: undefined, recovery: undefined, busy: true })

  // A running action is not silence: the dock states that it is working, so the
  // user does not read the empty panel as "nothing happened".
  const placeholder = target.document.querySelector('[data-dsh-redo-busy]')
  assert.equal(placeholder?.textContent, 'panel.busy')
  assert.equal(placeholder?.closest('[data-dsh-redo-panel]') === null, false, 'the placeholder is the dock panel')

  await harness.unmount()
})

test('the feedback line leaves only when it is explicitly dismissed', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)
  await harness.update({ pending: undefined, feedback: { tone: 'status', counts: { restored: 1, removed: 0, skipped: 0 } } })

  const dismiss = target.document.querySelector('.dsh-redo-panel-result .dsh-redo-link')
  assert.equal(dismiss?.textContent, 'feedback.dismiss')
  // No timer: the line is still there after a wait, so the only exit is a click
  // the user makes. A restore report that vanished on its own would take away
  // the one explanation of what the restore did.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(target.document.querySelector('.dsh-redo-panel-result') !== null)
  await pressAndSettle(target, dismiss)
  assert.equal(harness.dismissed, 1)
  assert.equal(target.document.querySelector('.dsh-redo-panel-result'), null)

  await harness.unmount()
})
test('an error is shown in the live panel, not in the row a retraction removed', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({ pending: undefined, feedback: { tone: 'error', failure: { ok: false, code: 'running' } } })

  const error = target.document.querySelector('.dsh-redo-panel-error')
  // The line carries its own explicit close ("dismiss") beside the message: the
  // feedback has no timer, so the only way it leaves is a deliberate action.
  assert.match(error?.textContent ?? '', /^error\.running/)
  assert.match(error?.textContent ?? '', /feedback\.dismiss$/)
  assert.equal(error?.getAttribute('role'), 'alert')
  assert.equal(target.anchor.querySelector('.dsh-redo-inline-error'), null, 'no error is stranded in the action seat')

  await harness.unmount()
})

test('a finished restore reports its counts once', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({
    pending: undefined,
    feedback: { tone: 'status', counts: { restored: 2, removed: 1, skipped: 3 }, detail: 'range incomplete: turn 3 was recycled' },
  })

  assert.equal(
    target.document.querySelector('.dsh-redo-panel-result .dsh-redo-panel-text')?.textContent,
    'restore.result(restored=2,removed=1,skipped=3)',
  )
  assert.equal(
    target.document.querySelector('.dsh-redo-panel-detail')?.textContent,
    'range incomplete: turn 3 was recycled',
    'a partial range is not reported as a clean count line',
  )

  await harness.unmount()
})

test('recovered content is offered with an explicit adopt choice', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({ recovery: { text: 'a message the human sent', files: [], auto: false } })

  assert.equal(panelText(target), 'recovery.text')
  assert.deepEqual(confirmLabels(target), ['recovery.adopt', 'recovery.discard'])
  await pressAndSettle(target, confirmButton(target, 'recovery.adopt'))
  assert.equal(harness.adopted.length, 1, 'the panel hands the live composer actions to the adoption path')
  assert.equal(harness.adopted[0], harness.panel.inputActions)

  await harness.unmount()
})

test('discarding recovered content removes it', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)

  await harness.update({ recovery: { text: 'x', files: [], auto: false } })
  await pressAndSettle(target, confirmButton(target, 'recovery.discard'))

  assert.equal(harness.discarded, 1)
  assert.equal(target.document.querySelector('.dsh-redo-panel'), null)

  await harness.unmount()
})

test('an empty composer adopts recovered content automatically, a typed one never is', options, async () => {
  const empty = flow([11])
  const emptyHarness = await actionHarness(empty)
  await emptyHarness.update({ recovery: { text: 'kept', files: [], auto: true } })
  assert.equal(emptyHarness.adopted.length, 1, 'an empty composer at confirmation time and now adopts without asking')
  await emptyHarness.unmount()

  const occupied = flow([11])
  const occupiedHarness = await actionHarness(occupied, {
    useInput: (selector) => selector({ draft: 'typed while it ran', attachmentIds: [] }),
  })
  await occupiedHarness.update({ recovery: { text: 'kept', files: [], auto: true } })
  assert.equal(occupiedHarness.adopted.length, 0, 'a draft typed meanwhile is never overwritten')
  assert.equal(panelText(occupied), 'recovery.text', 'the explicit choice stays reachable')
  await occupiedHarness.unmount()
})

test('the seat formats through the provided locale function, not an internal one', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target, {
    t: (key, params) => {
      const template = en[key] ?? key
      if (params === undefined) return template
      return Object.entries(params).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
        template,
      )
    },
  })

  assert.deepEqual(
    [...target.anchor.querySelectorAll('.dsh-redo-action')].map(node => node.getAttribute('aria-label')),
    ['Regenerate', 'Retract'],
  )
  await press(target, actionButton(target, 'Retract'))
  assert.equal(panelText(target), 'Retract this message?')

  await harness.unmount()
})
// ---------------------------------------------------------------------------
// Visibility ownership and flow discovery (R7, R8)
// ---------------------------------------------------------------------------

test('revisions never accumulate mark claims: one unmount releases them all', options, async () => {
  const target = flow([2, 11])
  let revision = 0
  let turns = [2]
  const listeners = new Set()
  const props = visibilityProps({
    hiddenTurns: () => turns,
    supersededRevision: () => revision,
    subscribeSuperseded: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(target.anchor)
  await act(async () => { root.render(react.createElement(target.entry.RedoVisibility, props)) })
  assert.equal(hidden(target, 2), true)

  // Table changes are refreshes, not new coordinators: they must not add a
  // claim that the single unmount below can never release.
  for (let change = 0; change < 20; change += 1) {
    await act(async () => {
      revision += 1
      turns = [2]
      for (const listener of listeners) listener()
    })
  }
  assert.equal(hidden(target, 2), true)

  await act(async () => { root.unmount() })
  assert.equal(hidden(target, 2), false, 'the last coordinator leaving must take the marks down')
})

test('a flow rebuilt by a view switch is claimed without a log change', options, async () => {
  const { dom, entry, observers } = realm()
  const document = dom.window.document
  // The conversation wrapper persists across a view switch; the flow inside it
  // is replaced. The coordinator lives in the input dock, not in the flow.
  const conversation = document.createElement('div')
  conversation.setAttribute('data-conversation-session', 'session-rewound')
  document.body.append(conversation)
  const dock = document.createElement('div')
  dock.setAttribute('data-input-dock', '')
  conversation.append(dock)
  const buildFlow = () => {
    const element = document.createElement('div')
    element.setAttribute('data-slot', 'conversation.chat.flow')
    for (const turn of [2, 11]) {
      const row = document.createElement('div')
      row.setAttribute('data-chat-turn', String(turn))
      row.setAttribute('data-chat-node-key', `node-${turn}`)
      element.append(row)
    }
    conversation.append(element)
    return element
  }
  const oldFlow = buildFlow()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(dock)
  await act(async () => {
    root.render(react.createElement(entry.RedoVisibility, visibilityProps({ hiddenTurns: () => [2] })))
  })
  assert.equal(oldFlow.querySelector('[data-chat-turn="2"]').hasAttribute('data-dsh-redo-hidden'), true)

  // Switch away and back: no event-window revision, only new DOM.
  await act(async () => { oldFlow.remove() })
  let newFlow
  await act(async () => {
    newFlow = buildFlow()
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  assert.equal(
    newFlow.querySelector('[data-chat-turn="2"]').hasAttribute('data-dsh-redo-hidden'),
    true,
    'a flow rebuilt with no log change must still hide the rewound turn',
  )
  assert.equal(newFlow.querySelector('[data-chat-turn="11"]').hasAttribute('data-dsh-redo-hidden'), false)

  await act(async () => { root.unmount() })
  assert.equal(newFlow.querySelector('[data-chat-turn="2"]').hasAttribute('data-dsh-redo-hidden'), false)
})
// ---------------------------------------------------------------------------
// R8: claims, readers and discovery are paired
// ---------------------------------------------------------------------------

test('two coordinators with different readers each register their own claim', options, async () => {
  const target = flow([2, 11])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { RedoVisibility } = target.entry
  const firstAnchor = target.document.createElement('div')
  firstAnchor.setAttribute('data-chat-turn', '2')
  const secondAnchor = target.document.createElement('div')
  secondAnchor.setAttribute('data-chat-turn', '11')
  target.flowElement.append(firstAnchor, secondAnchor)
  const first = createRoot(firstAnchor)
  const second = createRoot(secondAnchor)

  await act(async () => {
    first.render(react.createElement(RedoVisibility, visibilityProps({ hiddenTurns: () => [2] })))
    second.render(react.createElement(RedoVisibility, visibilityProps({ hiddenTurns: () => [11] })))
  })
  assert.equal(hidden(target, 2), true)
  assert.equal(hidden(target, 11), true)

  await act(async () => { first.unmount() })
  assert.equal(hidden(target, 2), false, 'the unmounted claim releases only its own reader')
  assert.equal(hidden(target, 11), true, 'the survivor installed its reader on the flow too')

  await act(async () => { second.unmount() })
  assert.equal(hidden(target, 11), false)
})

test('every coordinator of one conversation wrapper shares a single discovery observer', options, async t => {
  const target = flow([2, 11])
  const { document, flowElement, entry, observers } = target
  const conversation = document.querySelector('[data-conversation-session]')
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const props = visibilityProps({ hiddenTurns: () => [2] })
  const roots = []
  for (let index = 0; index < 3; index += 1) {
    const anchor = document.createElement('div')
    anchor.setAttribute('data-chat-turn', '11')
    flowElement.append(anchor)
    roots.push(createRoot(anchor))
  }
  // A coordinator must never search the whole document for flows: the wrapper it
  // sits in is the only place its own Session can render.
  const documentQueries = t.mock.method(document, 'querySelectorAll')
  try {
    const before = observers()
    await act(async () => {
      for (const root of roots) root.render(react.createElement(entry.RedoVisibility, props))
    })
    const documentFlowScans = documentQueries.mock.calls
      .filter(call => String(call.arguments[0]).includes('conversation.chat.flow')).length
    assert.equal(documentFlowScans, 0, 'flows are discovered inside the conversation wrapper, not the document')
    // One line-level observer for the flow and **one** discovery observer for the
    // wrapper, no matter how many coordinators live in it.
    assert.equal(observers() - before, 2, `one discovery observer per wrapper, one per flow; made ${observers() - before}`)

    // The shared observer is what finds a flow that arrives after the mount.
    const late = document.createElement('div')
    late.setAttribute('data-slot', 'conversation.chat.flow')
    const lateRow = document.createElement('div')
    lateRow.setAttribute('data-chat-turn', '2')
    late.append(lateRow)
    await act(async () => { conversation.append(late) })
    assert.equal(lateRow.hasAttribute('data-dsh-redo-hidden'), true, 'a late flow inside the wrapper is marked')
  } finally {
    for (const root of roots) await act(async () => root.unmount())
  }
})

test('the confirmation panel follows the 7-mode decision table without dead-end file buttons', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)
  const pending = {
    kind: 'retract', messageId: 'msg-1', target: 5, text: 'a message', images: [],
    laterTurns: 0, fileChanges: 'changed', composerEmpty: true, draftRev: 0, attachmentIds: [],
  }

  // checking (evidence undefined)
  await harness.update({ pending, evidence: undefined })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsChecking'])
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  // available
  await harness.update({ pending, evidence: { state: 'available', candidates: 3, integrity: { kind: 'complete' } } })
  assert.deepEqual(panelNotes(target), ['confirm.snapshots(count=3)'])
  assert.ok(target.document.body.textContent.includes('confirm.restoreRisk'))
  assert.deepEqual(confirmLabels(target), ['restore.onlyFiles', 'confirm.cancel', 'confirm.retractOnly', 'confirm.retractAndRestore'])

  // clean: no-snapshot(plain)
  await harness.update({ pending, evidence: { state: 'no-snapshot', candidates: 0, integrity: { kind: 'complete' }, reason: 'plain' } })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsClean'])
  assert.equal(target.document.body.textContent.includes('confirm.restoreRisk'), false)
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  // unrestorable: no-snapshot(tools-without-capture)
  await harness.update({
    pending,
    evidence: {
      state: 'no-snapshot',
      candidates: 0,
      integrity: { kind: 'unknown', detail: 'ran bash' },
      reason: 'tools-without-capture',
      opaqueTools: ['bash', 'mcp__netcatty__exec'],
    },
  })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsNoneTools'])
  assert.deepEqual(inlineToolNames(target), ['bash', 'mcp__netcatty__exec'])
  assert.equal(
    target.document.querySelector('.dsh-redo-tool-details'),
    null,
    'short names need no disclosure',
  )
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  // partial: no strict combined button, only conversation-only + loose captured-files restore
  await harness.update({
    pending,
    evidence: {
      state: 'partial',
      candidates: 2,
      integrity: { kind: 'swept', detail: 'reclaimed' },
      opaqueTools: ['mcp__netcatty__exec'],
    },
  })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsPartialTools(count=2)'])
  assert.deepEqual(inlineToolNames(target), ['mcp__netcatty__exec'])
  assert.deepEqual(confirmLabels(target), ['restore.onlyCaptured', 'confirm.cancel', 'confirm.retractOnly'])

  // unrestorable: swept (0 candidates)
  await harness.update({ pending, evidence: { state: 'unknown', candidates: 0, integrity: { kind: 'swept', detail: 'reclaimed' } } })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsSwept'])
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  // unrestorable: corrupt (0 candidates)
  await harness.update({ pending, evidence: { state: 'unknown', candidates: 0, integrity: { kind: 'corrupt', detail: 'bad json' } } })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsCorrupt'])
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  // generic unknown: keeps all 3 choices for submit-time Host verification
  await harness.update({ pending, evidence: { state: 'unknown', candidates: 0, integrity: { kind: 'unknown', detail: 'denied' } } })
  assert.deepEqual(panelNotes(target), ['confirm.snapshotsUnknown'])
  assert.deepEqual(confirmLabels(target), ['restore.onlyFiles', 'confirm.cancel', 'confirm.retractOnly', 'confirm.retractAndRestore'])

  // fileChanges === 'none' stays completely quiet regardless of evidence
  await harness.update({
    pending: { ...pending, fileChanges: 'none' },
    evidence: { state: 'unknown', candidates: 0, integrity: { kind: 'unknown', detail: 'denied' } },
  })
  assert.deepEqual(panelNotes(target), [])
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  await harness.unmount()
})

test('the confirmation panel keeps many opaque tool names compact and expandable', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)
  const names = [
    'bash', 'mcp__alpha__exec', 'mcp__beta__write', 'mcp__gamma__delete', 'mcp__delta__move',
  ]
  const pending = {
    kind: 'retract', messageId: 'msg-1', target: 5, text: 'a message', images: [],
    laterTurns: 0, fileChanges: 'unknown', composerEmpty: true, draftRev: 0, attachmentIds: [],
  }
  await harness.update({
    pending,
    evidence: {
      state: 'no-snapshot',
      candidates: 0,
      integrity: { kind: 'unknown', detail: 'opaque tools ran' },
      reason: 'tools-without-capture',
      opaqueTools: names,
    },
  })

  assert.deepEqual(
    panelNotes(target),
    ['confirm.snapshotsNoneTools'],
    'the inline note shows only the first three names',
  )
  assert.deepEqual(
    inlineToolNames(target),
    ['bash', 'mcp__alpha__exec', 'mcp__beta__write'],
    'the inline chips show the first three names',
  )
  const details = target.document.querySelector('.dsh-redo-tool-details')
  assert.ok(details !== null, 'the complete list stays available')
  assert.equal(details.querySelector('summary')?.textContent, 'confirm.allTools(count=5)')
  assert.deepEqual(
    allToolNames(target),
    names,
    'expanding the native disclosure exposes every distinct tool name',
  )
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retract'])

  await harness.unmount()
})

test('a long tool name stays single-line and exposes its full value through the disclosure', options, async () => {
  const target = flow([11])
  const harness = await actionHarness(target)
  const longName = 'mcp__very_long_server_name__very_long_tool_name'
  const pending = {
    kind: 'retract', messageId: 'msg-1', target: 5, text: 'a message', images: [],
    laterTurns: 0, fileChanges: 'unknown', composerEmpty: true, draftRev: 0, attachmentIds: [],
  }
  await harness.update({
    pending,
    evidence: {
      state: 'no-snapshot',
      candidates: 0,
      integrity: { kind: 'unknown', detail: 'opaque tools ran' },
      reason: 'tools-without-capture',
      opaqueTools: [longName],
    },
  })

  assert.deepEqual(panelNotes(target), ['confirm.snapshotsNoneTools'])
  assert.deepEqual(inlineToolNames(target), [longName])
  const inline = target.document.querySelector('.dsh-redo-tool-names .dsh-redo-tool-name')
  assert.equal(inline?.getAttribute('title'), longName, 'pointer users can read the bounded value')
  const details = target.document.querySelector('.dsh-redo-tool-details')
  assert.ok(details !== null, 'the full value stays reachable without a hover-only tooltip')
  assert.equal(details.querySelector('summary')?.textContent, 'confirm.fullToolNames')
  assert.deepEqual(allToolNames(target), [longName])

  await harness.unmount()
})

// ---------------------------------------------------------------------------
// U3: capability-driven user-actions seat, turnTail fallback & zero rerenders
// ---------------------------------------------------------------------------

test('RedoUserActions renders native icon buttons beside official copy/third-party while RedoTurnTail yields null', options, async () => {
  const target = flow([11])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const presence = seatPresenceStore(true)
  const store = operationStore()
  const opened = []
  const base = rowProps({
    seatPresence: presence,
    operations: { subscribe: store.subscribe, snapshot: store.snapshot },
    openAction: (action, instant) => {
      opened.push({ action, instant })
      if (!instant) store.set({ pending: action })
    },
  })

  // Official user icon row carrying clock, copy, third-party action, and our user-actions outlet.
  const iconRow = target.document.createElement('div')
  iconRow.setAttribute('data-clock', 'start')
  const copy = target.document.createElement('button')
  copy.setAttribute('data-official-copy', '')
  const thirdParty = target.document.createElement('button')
  thirdParty.setAttribute('data-third-party', '')
  const userActionsOutlet = target.document.createElement('span')
  iconRow.append(copy, thirdParty, userActionsOutlet)
  target.anchor.append(iconRow)

  const tailContainer = target.document.createElement('div')
  target.anchor.append(tailContainer)

  const userActionsRoot = createRoot(userActionsOutlet)
  const tailRoot = createRoot(tailContainer)
  await act(async () => {
    userActionsRoot.render(react.createElement(target.entry.RedoUserActions, { ...base, messageId: 'msg-1' }))
    tailRoot.render(react.createElement(target.entry.RedoTurnTail, base))
  })

  // Zero duplication: user-actions renders two icon buttons, turnTail returns null.
  assert.notEqual(iconRow.querySelector('[data-official-copy]'), null)
  assert.notEqual(iconRow.querySelector('[data-third-party]'), null)
  assert.deepEqual(
    [...userActionsOutlet.querySelectorAll('.dsh-redo-icon-action')].map(node => node.getAttribute('aria-label')),
    ['action.retry', 'action.retract'],
  )
  assert.equal(tailContainer.querySelector('.dsh-redo-tail') === null, true, 'turnTail must return null while user-actions is active')

  // Clicking retract opens confirmation and marks data-action-ongoing on the user-actions buttons.
  await press(target, userActionsOutlet.querySelector('.dsh-redo-icon-action[aria-label="action.retract"]'))
  assert.equal(opened.length, 1)
  assert.equal(opened[0].action.target, 251)
  for (const btn of userActionsOutlet.querySelectorAll('.dsh-redo-icon-action')) {
    assert.equal(btn.getAttribute('data-action-ongoing'), 'true', 'active confirmation keeps hover-hidden icon row visible')
  }

  // Dynamic teardown of user-actions declaration hands control straight back to RedoTurnTail.
  await act(async () => {
    userActionsRoot.unmount()
    presence.set(false)
  })
  assert.equal(tailContainer.querySelector('.dsh-redo-tail') !== null, true, 'turnTail takes over automatically when user-actions collapses')
  assert.equal(tailContainer.querySelectorAll('.dsh-redo-action').length, 2)

  // Re-declaring user-actions cleanly suppresses turnTail again with zero duplicate buttons.
  const userActionsRoot2 = createRoot(userActionsOutlet)
  await act(async () => {
    presence.set(true)
    userActionsRoot2.render(react.createElement(target.entry.RedoUserActions, { ...base, messageId: 'msg-1' }))
  })
  assert.equal(tailContainer.querySelector('.dsh-redo-tail') === null, true)
  assert.equal(target.document.querySelectorAll('.dsh-redo-action').length, 2)

  await act(async () => {
    userActionsRoot2.unmount()
    tailRoot.unmount()
  })
})

test('RedoUserActions uses aria-disabled + data-unavailable and guards clicks when unavailable', options, async () => {
  const target = flow([11])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const opened = []
  const base = rowProps({
    isRunning: () => true,
    openAction: (action) => { opened.push(action) },
  })
  const root = createRoot(target.anchor)
  await act(async () => {
    root.render(react.createElement(target.entry.RedoUserActions, { ...base, messageId: 'msg-1' }))
  })
  const buttons = [...target.anchor.querySelectorAll('.dsh-redo-icon-action')]
  assert.equal(buttons.length, 2)
  for (const btn of buttons) {
    assert.equal(btn.getAttribute('aria-disabled'), 'true')
    assert.equal(btn.hasAttribute('data-unavailable'), true)
    assert.equal(btn.disabled, false, 'keeps hover title reachable on unavailable icon buttons')
    assert.equal(btn.getAttribute('title'), 'action.running')
    await press(target, btn)
  }
  assert.equal(opened.length, 0, 'guarded onClick refuses unavailable clicks')
  await act(async () => { root.unmount() })
})

test('unrelated assistant streaming publications cause 0 rerenders of RedoUserActions and index each snapshot once', options, async () => {
  const target = flow([11])
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const userNode = {
    kind: 'user',
    visibility: 'visible',
    data: { messageId: 'msg-1', seq: 251, content: [{ type: 'text', text: 'steady prompt' }] },
  }
  let assistantText = 'chunk-0'
  let valueCalls = 0
  const makeSnapshot = () => {
    const nodes = [
      userNode,
      { kind: 'assistant', visibility: 'visible', data: { seq: 252, content: [{ type: 'text', text: assistantText }] } },
    ]
    return {
      locations: { getTurn: () => ['u-1', 'a-1'] },
      nodes: {
        get: (key) => (key === 'u-1' ? nodes[0] : nodes[1]),
        values: () => {
          valueCalls += 1
          return nodes
        },
      },
    }
  }
  let current = makeSnapshot()
  const chatListeners = new Set()
  // Real selector hook semantics: memoize previous selection and bail out when `equals(prev, next)` is true.
  const useChat = (selector, equals) => {
    const cache = react.useRef({ initialized: false, value: undefined })
    const getSnapshot = () => {
      const next = selector(current)
      if (cache.current.initialized && equals !== undefined && equals(cache.current.value, next)) {
        return cache.current.value
      }
      cache.current = { initialized: true, value: next }
      return next
    }
    return react.useSyncExternalStore(
      (listener) => {
        chatListeners.add(listener)
        return () => { chatListeners.delete(listener) }
      },
      getSnapshot,
    )
  }
  const stableInput = { draft: '', attachmentIds: [], draftRev: 0, phase: 'plain' }
  const useInput = (selector, equals) => {
    const cache = react.useRef({ initialized: false, value: undefined })
    const next = selector(stableInput)
    if (!cache.current.initialized || equals === undefined || !equals(cache.current.value, next)) {
      cache.current = { initialized: true, value: next }
    }
    return cache.current.value
  }
  const base = rowProps({ useChat, useInput })
  let renders = 0
  function TrackedUserActions(props) {
    renders += 1
    return react.createElement(target.entry.RedoUserActions, props)
  }
  const root = createRoot(target.anchor)
  await act(async () => {
    root.render(react.createElement(react.Fragment, null,
      react.createElement(TrackedUserActions, { ...base, messageId: 'msg-1' }),
      react.createElement(target.entry.RedoUserActions, { ...base, messageId: 'msg-1' }),
    ))
  })
  const rendersAfterMount = renders
  const valuesAfterMount = valueCalls
  // Both mounted seats shared one WeakMap index build for the initial snapshot.
  assert.equal(valuesAfterMount, 1, 'WeakMap caches target index per ChatSnapshot across seats')

  // Simulate 20 streaming chunks updating the assistant node while user node stays identical.
  for (let chunk = 1; chunk <= 20; chunk += 1) {
    assistantText = `chunk-${String(chunk)}`
    current = makeSnapshot()
    await act(async () => {
      for (const listener of [...chatListeners]) listener()
    })
  }
  assert.equal(renders - rendersAfterMount, 0, 'unrelated assistant streaming must cause 0 user-action rerenders')
  // Exactly 1 index build per new ChatSnapshot even with 2 mounted user-action instances.
  assert.equal(valueCalls - valuesAfterMount, 20, 'each snapshot is indexed at most once across all seats')

  await act(async () => { root.unmount() })
})
