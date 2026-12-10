/**
 * DOM regression net for the row the plugin owns: what a rewound Turn does to
 * the flow, and what each of the three actions does to the composer.
 *
 * Hiding: the reported session was rewound from its first message; the model
 * context lost every later Turn and the transcript kept showing them. Hiding
 * started from this plugin's own `user` cell, and a goal round renders no such
 * cell, so a rewound goal Turn had nothing to trigger its removal.
 *
 * Actions: `撤回` is an immediate, permanent retraction performed by the Host
 * command, and `重新生成` rewrites the same span through the prompt path. The
 * two share one inline confirmation because both are destructive, and the
 * composer is only refilled after the Host says the retraction landed — a
 * refusal that still clobbered the composer would be the worst outcome this UI
 * can produce.
 *
 * This renders the **real row component** into a real DOM shaped like the Chat
 * flow, then reads the marks the component wrote. Nothing of the plugin's own
 * code is mocked; only the Host props it is handed are.
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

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
  return { dom, entry: module.exports }
}

const { createRoot } = await import('react-dom/client')
const act = react.act ?? (await import('react-dom/test-utils')).act

/**
 * A Chat flow holding one row per Turn, plus this plugin's row in the last one.
 * @param turns - Turn numbers the flow renders.
 * @returns the document, the flow element, and the anchor the row mounts into.
 */
function flow(turns) {
  const { dom, entry } = realm()
  const document = dom.window.document
  const flowElement = document.createElement('div')
  flowElement.setAttribute('data-slot', 'conversation.chat.flow')
  document.body.append(flowElement)
  let anchor = null
  for (const turn of turns) {
    const row = document.createElement('div')
    row.setAttribute('data-chat-turn', String(turn))
    row.setAttribute('data-chat-node-key', `node-${turn}`)
    flowElement.append(row)
    anchor = row
  }
  return { dom, document, flowElement, anchor, entry }
}

/**
 * The props the Host hands one user row, with everything the row does not drive.
 *
 * `t` echoes its key and its parameters instead of looking prose up: these tests
 * assert which dictionary key and which counts reached the DOM, not how one
 * language happens to word them.
 */
function rowProps(overrides) {
  return {
    node: {
      data: {
        seq: 251,
        time: 1_700_000_000_000,
        content: [{ type: 'text', text: 'a message the human sent' }],
        source: { kind: 'user', rpcId: 'rpc-1' },
      },
    },
    renderFactorySlot: () => null,
    loadImage: () => {},
    t: (key, params) => params === undefined
      ? key
      : `${key}(${Object.entries(params).map(([name, value]) => `${name}=${String(value)}`).join(',')})`,
    sessionId: 'session-rewound',
    localeId: 'zh',
    inputActions: { setDraft() {}, addAttachments: () => true },
    useInput: (selector) => selector({ draft: '', attachmentIds: [] }),
    resend: async () => ({ ok: true }),
    retract: async () => ({ ok: true, draftIds: [] }),
    focusComposer: () => {},
    restoreFiles: async () => ({ ok: true, restored: 0, removed: 0, skipped: 0 }),
    laterTurns: () => 0,
    subscribeRunning: () => () => {},
    isRunning: () => false,
    subscribeSuperseded: () => () => {},
    supersededRevision: () => 0,
    isHidden: () => false,
    shadowedCommandKeys: () => [],
    hiddenTurns: () => [],
    changedFiles: () => false,
    ...overrides,
  }
}

/** Render one row into the flow's last Turn and flush its effects. */
async function renderRow(target, overrides) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { RedoUserMessage } = target.entry
  const root = createRoot(target.anchor)
  await act(async () => {
    root.render(react.createElement(RedoUserMessage, rowProps(overrides)))
  })
  return root
}

/** Whether the flow's row for `turn` is marked hidden. */
function hidden(target, turn) {
  return target.flowElement.querySelector(`[data-chat-turn="${String(turn)}"]`)
    ?.hasAttribute('data-dsh-redo-hidden') === true
}

/** One of the three icon buttons, found by the label the row gave it. */
function actionButton(target, label) {
  return target.document.querySelector(`.dsh-redo-action[aria-label="${label}"]`)
}

/** One button of the inline confirmation, found by its visible text. */
function confirmButton(target, label) {
  return [...target.document.querySelectorAll('.dsh-redo-confirm button')]
    .find(node => node.textContent === label)
}

/** The visible labels of the inline confirmation, in DOM order. */
function confirmLabels(target) {
  return [...target.document.querySelectorAll('.dsh-redo-confirm button')]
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
  const { RedoUserMessage } = target.entry
  const props = rowProps({ hiddenTurns: () => [2] })
  const first = createRoot(target.anchor)
  const secondAnchor = target.document.createElement('div')
  secondAnchor.setAttribute('data-chat-turn', '11')
  target.flowElement.append(secondAnchor)
  const second = createRoot(secondAnchor)
  await act(async () => {
    first.render(react.createElement(RedoUserMessage, props))
    second.render(react.createElement(RedoUserMessage, props))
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
  const props = rowProps({ hiddenTurns: () => [2, 3], shadowedCommandKeys: () => keys })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(anchor)
  const render = count => root.render(react.createElement(react.StrictMode, null,
    Array.from({ length: count }, (_, key) => react.createElement(entry.RedoUserMessage, { ...props, key }))))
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
  document.body.append(otherFlow)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const otherRoot = createRoot(otherAnchor)
  const root = createRoot(target.anchor)
  const props = rowProps({ hiddenTurns: () => [2] })
  try {
    await act(async () => { otherRoot.render(react.createElement(entry.RedoUserMessage, props)) })
    await act(async () => { root.render(react.createElement(entry.RedoUserMessage, props)) })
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
// Actions
// ---------------------------------------------------------------------------

test('a row offers exactly the three actions under the bubble', options, async () => {
  const target = flow([11])
  const root = await renderRow(target)

  assert.deepEqual(
    [...target.document.querySelectorAll('.dsh-redo-action')].map(node => node.getAttribute('aria-label')),
    ['action.copy', 'action.retry', 'action.retract'],
  )

  await act(async () => { root.unmount() })
})

test('撤回 asks first even when nothing follows the message', options, async () => {
  // A retraction is permanent, so it never fires from the button itself — even
  // for the newest message, where there is no "later turns" cost to confirm.
  const target = flow([11])
  const root = await renderRow(target, { laterTurns: () => 0 })

  await press(target, actionButton(target, 'action.retract'))

  assert.notEqual(target.document.querySelector('.dsh-redo-confirm'), null, 'the permanent retraction always asks')
  assert.deepEqual(confirmLabels(target), ['confirm.cancel', 'confirm.retractOnly'])
  assert.equal(target.document.querySelector('.dsh-redo-confirm-text').textContent, 'confirm.retractLatest')

  await act(async () => { root.unmount() })
})

test('a retraction of a middle message names how many turns it takes with it', options, async () => {
  const target = flow([2, 3, 11])
  const root = await renderRow(target, { laterTurns: () => 2 })

  await press(target, actionButton(target, 'action.retract'))

  assert.equal(
    target.document.querySelector('.dsh-redo-confirm-text').textContent,
    'confirm.retractText(count=2)',
  )

  await act(async () => { root.unmount() })
})

test('the file variant offers four choices and says what it cannot restore', options, async () => {
  const target = flow([2, 11])
  const root = await renderRow(target, { laterTurns: () => 1, changedFiles: () => true })

  await press(target, actionButton(target, 'action.retract'))

  assert.deepEqual(confirmLabels(target), [
    'confirm.cancel', 'confirm.retractOnly', 'restore.onlyFiles', 'confirm.retractAndRestore',
  ])
  const notes = [...target.document.querySelectorAll('.dsh-redo-confirm-note')].map(node => node.textContent)
  assert.ok(notes.includes('restore.files'), 'the row says the turn changed files')
  assert.deepEqual(
    notes,
    ['restore.files', 'restore.shellNote'],
    'the shell caveat sits next to the choice it limits',
  )

  await act(async () => { root.unmount() })
})

test('a non-empty composer is named as replaced before a retraction refills it', options, async () => {
  const target = flow([11])
  const root = await renderRow(target, {
    useInput: (selector) => selector({ draft: 'half-typed question', attachmentIds: [] }),
  })

  await press(target, actionButton(target, 'action.retract'))

  const notes = [...target.document.querySelectorAll('.dsh-redo-confirm-note')].map(node => node.textContent)
  assert.deepEqual(notes, ['confirm.retractReplace'])

  await act(async () => { root.unmount() })
})

test('仅撤回对话 refills the composer only after the host confirmed the retraction', options, async () => {
  const target = flow([11])
  const seen = { draft: undefined, drafts: undefined, retracted: undefined, order: [] }
  const root = await renderRow(target, {
    inputActions: {
      setDraft(text) { seen.draft = text; seen.order.push('draft') },
      addAttachments(ids) { seen.drafts = ids; seen.order.push('attachments'); return true },
    },
    focusComposer: () => { seen.order.push('focus') },
    retract: async (seq, images, restore) => {
      seen.retracted = { seq, images, restore }
      return { ok: true, draftIds: ['draft-1'] }
    },
  })

  await press(target, actionButton(target, 'action.retract'))
  assert.equal(seen.draft, undefined, 'opening the confirmation must not touch the composer')

  await pressAndSettle(target, confirmButton(target, 'confirm.retractOnly'))

  // Field by field: the argument object was built inside the plugin's realm, so
  // a structural deep-equal would trip over the foreign prototypes.
  assert.equal(seen.retracted?.seq, 251)
  assert.equal(seen.retracted?.images.length, 0)
  assert.equal(seen.retracted?.restore, false)
  assert.equal(seen.draft, 'a message the human sent')
  assert.deepEqual(seen.drafts, ['draft-1'])
  // The keyboard comes first: the composer's own `focus()` restores the caret
  // it last held, so focusing after the refill would put the caret back at the
  // start. `setDraft` is what moves it to the end of the restored text.
  assert.deepEqual(seen.order, ['focus', 'draft', 'attachments'])
  assert.equal(target.document.querySelector('.dsh-redo-confirm'), null)

  await act(async () => { root.unmount() })
})

test('a refused retraction shows the host reason and refills nothing', options, async () => {
  const target = flow([11])
  const seen = { draft: undefined, drafts: undefined, focus: 0 }
  const root = await renderRow(target, {
    inputActions: {
      setDraft(text) { seen.draft = text },
      addAttachments(ids) { seen.drafts = ids; return true },
    },
    focusComposer: () => { seen.focus += 1 },
    retract: async () => ({ ok: false, code: 'rejected', message: 'redo: the session is still generating' }),
  })

  await press(target, actionButton(target, 'action.retract'))
  await pressAndSettle(target, confirmButton(target, 'confirm.retractOnly'))

  assert.equal(seen.draft, undefined, 'a refused retraction must leave the composer alone')
  assert.equal(seen.drafts, undefined)
  assert.equal(seen.focus, 0, 'and must not steal the caret either')
  assert.equal(
    target.document.querySelector('.dsh-redo-inline-error')?.textContent,
    'redo: the session is still generating',
  )

  await act(async () => { root.unmount() })
})

test('撤回并恢复文件 asks the host for both in one call', options, async () => {
  const target = flow([11])
  const seen = { retracted: undefined }
  const root = await renderRow(target, {
    changedFiles: () => true,
    retract: async (seq, images, restore) => {
      seen.retracted = { seq, images, restore }
      return { ok: true, draftIds: [] }
    },
  })

  await press(target, actionButton(target, 'action.retract'))
  await pressAndSettle(target, confirmButton(target, 'confirm.retractAndRestore'))

  assert.equal(seen.retracted?.seq, 251)
  assert.equal(seen.retracted?.images.length, 0)
  assert.equal(seen.retracted?.restore, true)

  await act(async () => { root.unmount() })
})

test('仅恢复文件 reports what the host actually restored', options, async () => {
  const target = flow([11])
  const seen = { restored: 0 }
  const root = await renderRow(target, {
    changedFiles: () => true,
    restoreFiles: async (seq) => {
      seen.restored = seq
      return { ok: true, restored: 2, removed: 1, skipped: 3 }
    },
  })

  await press(target, actionButton(target, 'action.retract'))
  await pressAndSettle(target, confirmButton(target, 'restore.onlyFiles'))

  assert.equal(seen.restored, 251)
  assert.equal(
    target.document.querySelector('.dsh-redo-inline-result')?.textContent,
    'restore.result(restored=2,removed=1,skipped=3)',
  )
  assert.equal(target.document.querySelector('.dsh-redo-confirm'), null, 'the choice closes once it ran')

  await act(async () => { root.unmount() })
})

test('a refused file restore shows the host verdict instead of a count line', options, async () => {
  const target = flow([11])
  const root = await renderRow(target, {
    changedFiles: () => true,
    restoreFiles: async () => ({ ok: false, code: 'rejected', message: 'redo: turn 11 changed no files' }),
  })

  await press(target, actionButton(target, 'action.retract'))
  await pressAndSettle(target, confirmButton(target, 'restore.onlyFiles'))

  assert.equal(target.document.querySelector('.dsh-redo-inline-result'), null)
  assert.equal(
    target.document.querySelector('.dsh-redo-inline-error')?.textContent,
    'redo: turn 11 changed no files',
  )

  await act(async () => { root.unmount() })
})

test('重新生成 with nothing after it and no file change is one click', options, async () => {
  const target = flow([11])
  let resent = 0
  const root = await renderRow(target, {
    laterTurns: () => 0,
    changedFiles: () => false,
    resend: async () => { resent += 1; return { ok: true } },
  })

  await pressAndSettle(target, actionButton(target, 'action.retry'))

  assert.equal(resent, 1)
  assert.equal(target.document.querySelector('.dsh-redo-confirm'), null, 'nothing to confirm')

  await act(async () => { root.unmount() })
})

test('重新生成 confirms when later turns would leave, and offers the file restore', options, async () => {
  const target = flow([2, 11])
  const seen = []
  const root = await renderRow(target, {
    laterTurns: () => 3,
    changedFiles: () => true,
    resend: async (_seq, _parts, restore) => { seen.push(restore); return { ok: true } },
  })

  await press(target, actionButton(target, 'action.retry'))
  assert.deepEqual(confirmLabels(target), [
    'confirm.cancel', 'confirm.retryOnly', 'restore.onlyFiles', 'confirm.retryAndRestore',
  ])
  // The text node itself: the notes below it are separate spans.
  assert.equal(target.document.querySelector('.dsh-redo-confirm-text').firstChild.textContent, 'confirm.retryText(count=3)')

  await pressAndSettle(target, confirmButton(target, 'confirm.retryAndRestore'))
  assert.deepEqual(seen, [true])

  await act(async () => { root.unmount() })
})

test('a retry whose send failed after the retraction puts the content back', options, async () => {
  const target = flow([11])
  const seen = { draft: undefined, drafts: undefined }
  const root = await renderRow(target, {
    changedFiles: () => true,
    inputActions: {
      setDraft(text) { seen.draft = text },
      addAttachments(ids) { seen.drafts = ids; return true },
    },
    resend: async () => ({ ok: false, code: 'rejected', message: 'carrier stopped', draftIds: ['draft-7'] }),
  })

  await press(target, actionButton(target, 'action.retry'))
  await pressAndSettle(target, confirmButton(target, 'confirm.retryAndRestore'))

  assert.equal(target.document.querySelector('.dsh-redo-inline-error')?.textContent, 'carrier stopped')
  // 重新生成并恢复文件 retracts before it sends, so by the time the send fails
  // the message is already out of the log. The drafts it returns are the only
  // thing standing between that failure and losing what the user wrote.
  assert.equal(seen.draft, 'a message the human sent')
  assert.deepEqual(seen.drafts, ['draft-7'])

  await act(async () => { root.unmount() })
})
