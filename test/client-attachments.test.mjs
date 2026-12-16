/**
 * Exercise the registered browser actions against the complete-reference image
 * read API, the Host command that performs the retraction, and the composer
 * surface that adopts what a permanent action took out of the log.
 *
 * Three orderings are the whole point of this file:
 *
 * - the bytes are read **before** the command, because a retraction is
 *   permanent — an image that can no longer be read has to stop the click while
 *   the message is still there;
 * - a destructive commit re-reads the target, the Session generation, the
 *   running flag and the confirmed span **after** every await, because the row
 *   that opened it proved those facts earlier;
 * - recovered content is adopted only through focus → draft → attachments, and a
 *   refused attachment keeps the payload instead of dropping it.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

import { RETRY_NOT_ADMITTED } from '../src/protocol.ts'

// Compile the actual browser entry without mounting React. Capture its slots'
// injected faces; only the Host services and composer boundary are replaced.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/index.tsx', import.meta.url))],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  packages: 'external',
})
const module = { exports: {} }
const sandbox = {
  module,
  exports: module.exports,
  require(name) {
    if (name === 'react' || name === 'react/jsx-runtime' || name === 'react-dom') return {}
    throw new Error(`unexpected runtime dependency: ${name}`)
  },
  File, Uint8Array, btoa, setTimeout,
  // The evidence query owns an AbortController, as a browser page has one.
  AbortController: globalThis.AbortController,
  crypto: { randomUUID },
}
runInNewContext(bundle.outputFiles[0].text, sandbox)
const { apply } = module.exports

/** One Session event window, in the shape the controller publishes. */
function makeSource(events) {
  const listeners = new Set()
  let entries = events.map(event => ({ type: 'event', event }))
  let revision = 0
  let snapshot = { entries, revision, hasMore: false, change: { kind: 'replace', entries } }
  const publish = (next) => {
    entries = next.map(event => ({ type: 'event', event }))
    revision += 1
    snapshot = { entries, revision, hasMore: false, change: { kind: 'replace', entries } }
    for (const listener of [...listeners]) listener()
  }
  const source = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish,
  }
  return source
}

/**
 * Mount the browser entry over stand-in Host services.
 * @param options - make the stored image unreadable, what the command Remote
 *   should answer with, whether the Session resolves a scope, whether the prompt
 *   is refused, and whether image reads are held open.
 * @returns both seats' faces and every boundary call in the order it happened.
 */
function setup({
  unreadable = false,
  result = { kind: 'success' },
  transport,
  focusable = true,
  promptFailure,
  holdRead = false,
} = {}) {
  const data = Uint8Array.of(0, 1, 127, 128, 254, 255)
  const image = {
    attachmentId: `image-${randomUUID()}`,
    mediaType: 'image/png', bytes: data.length, width: 2, height: 1,
    name: 'picture.png', originalDimensions: { width: 4, height: 2 },
  }
  const calls = { order: [], reads: [], commands: [], drafts: [], prompts: [], focus: [], workspaceReads: [] }
  // The composer's own state, as SessionInput.state publishes it: adoption reads
  // it at the moment of writing, so the harness's fake draft and this object must
  // be the same fact.
  const composer = { draft: '', draftRev: 0, phase: 'plain', attachmentIds: [] }
  calls.composer = composer
  let releaseRead = () => {}
  const readGate = holdRead ? new Promise((resolve) => { releaseRead = resolve }) : undefined
  const session = {
    running: false,
    getSnapshot: () => ({ running: session.running }),
    subscribe: () => () => {},
    async readAttachment(attachment) {
      calls.order.push(`read:${String(attachment.name)}`)
      calls.reads.push(attachment)
      if (readGate !== undefined) await readGate
      // DSH's gateway now requires the whole ImageAttachmentRef, verifying its
      // ID, media type, byte count and dimensions against storage.
      if (unreadable || JSON.stringify(attachment) !== JSON.stringify(image)) {
        return { ok: false, error: { code: 'session/attachment-invalid', message: 'complete image reference required' } }
      }
      return { ok: true, value: { attachment, data } }
    },
    async prompt(...args) {
      calls.order.push('prompt')
      calls.prompts.push(args)
      if (promptFailure !== undefined) return { ok: false, error: { code: 'transport', message: promptFailure } }
      return { ok: true, value: { accepted: true } }
    },
    setRunning(next) { session.running = next },
  }
  const conversation = {
    createDrafts(id, files, uploadImages) {
      calls.order.push(`drafts:${String(files.length)}`)
      calls.drafts.push({ id, files, uploadImages })
      return files.map((_, index) => ({ id: `draft-${index}` }))
    },
    // The per-Session input facade: the only public route to `SessionInput`.
    input: {
      for: (actx) => ({
        focus() { calls.focus.push(actx); calls.order.push('focus') },
        state: { getSnapshot: () => ({ ...composer, attachmentIds: [...composer.attachmentIds] }) },
      }),
    },
  }
  const actx = { get: (name) => (name === 'conversation' ? conversation : undefined) }
  const sessionId = `session-${randomUUID()}`
  const source = makeSource([])
  // The Host publishes one binding object per retained generation; identity is
  // the generation signal the commit checks compare.
  let binding = { session, eventSource: source }
  const faces = new Map()
  let workspaceFilesSub
  apply({
    effect(fn, label) {
      if (typeof label === 'string' && label.includes('workspace files')) fn?.()
    },
    inject(services, callback) {
      if (Array.isArray(services) && services.includes('remote.workspaceFiles')) {
        workspaceFilesSub = callback({
          remote: {
            workspaceFiles: {
              async readBytes(...args) {
                calls.workspaceReads.push(args)
                return { ok: false, error: { code: 'workspace-file/not-found', message: 'missing' } }
              },
            },
          },
        })
      }
      return { dispose() { workspaceFilesSub?.() } }
    },
    locale: { register() {} },
    slots: {
      inject(_name, factory) { factory() },
      register(definition) {
        faces.set(`${definition.name}:${definition.id}`, definition.inject(sessionId))
        return () => {}
      },
    },
    sessions: {
      binding: () => binding,
      retainInfo: () => ({
        getSnapshot: () => ({ referenceCount: 1, retainedBy: {} }),
        subscribe: () => () => {},
      }),
      // A row can render before its Session is retained, which is why focus has
      // to survive an unresolved scope.
      scope: () => (focusable ? actx : undefined),
    },
    conversation,
    remote: { commands: {
      async execute(...args) {
        calls.order.push(`command:${String(args[1])}`)
        calls.commands.push(args)
        if (transport !== undefined) return transport
        return { ok: true, value: { result } }
      },
    } },
  })
  const row = faces.get('conversation.chat.turnTail:redo-actions')
  const panel = faces.get('conversation.input.dock:redo-panel')
  const visibility = faces.get('conversation.input.dock:redo-visibility')
  assert.ok(row, 'the production Turn-tail slot must register its actions')
  assert.ok(panel, 'the production confirmation panel must register')
  assert.ok(visibility, 'the production visibility seat must register')
  return {
    row, panel, visibility, calls, image, data, sessionId, actx, source, session,
    releaseRead: () => { releaseRead() },
    /** Publish durable events on the live window, as a running Turn would. */
    publish: (events) => { source.publish(events) },
    /** Replace the Session's live generation, as a release/re-materialize does. */
    rebind: (nextSession = session) => { binding = { session: nextSession, eventSource: source } },
    /** Drop the live binding entirely, as the last view releasing the Session does. */
    release: () => { binding = undefined },
  }
}

/** One durable window with a single answered Turn whose user message is seq 1. */
function windowWithTurn() {
  let seq = 0
  const events = []
  const push = (type, surfaceOp, data) => {
    const event = { type, seq: seq++, ...surfaceOp === undefined ? {} : { surfaceOp }, ...data === undefined ? {} : { data } }
    events.push(event)
    return event
  }
  push('turn/start', undefined, { turn: 1 })
  push('user/message', 'append', {
    id: 'msg-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'first question' }],
  })
  push('assistant/message', 'append', { turn: 1, step: 1, message: { id: 'a-1', role: 'assistant', content: [] } })
  push('turn/end', undefined, { turn: 1, reason: { kind: 'completed' } })
  return events
}

/** The same window with the shipped recorder's change card, so files are 'changed'. */
function windowWithChanges() {
  const events = windowWithTurn()
  events.splice(3, 0, { type: 'workspace/changes', seq: 3, data: { turn: 1, changes: [{ path: 'demo.txt' }] } })
  return events
}

/** The same window plus one more answered Turn, so a later Turn exists. */
function windowWithSecondTurn() {
  let seq = 4
  const events = windowWithTurn()
  const push = (type, surfaceOp, data) => {
    const event = { type, seq: seq++, ...surfaceOp === undefined ? {} : { surfaceOp }, ...data === undefined ? {} : { data } }
    events.push(event)
    return event
  }
  push('turn/start', undefined, { turn: 2 })
  push('user/message', 'append', {
    id: 'msg-2', role: 'user', source: { kind: 'user', rpcId: 'rpc-2' }, content: [{ type: 'text', text: 'second question' }],
  })
  push('assistant/message', 'append', { turn: 2, step: 1, message: { id: 'a-2', role: 'assistant', content: [] } })
  push('turn/end', undefined, { turn: 2, reason: { kind: 'completed' } })
  return events
}

/** The action a row would capture for a message whose Turn provably ran no tool. */
function action(overrides) {
  return {
    kind: 'retract',
    messageId: 'msg-1',
    target: 1,
    text: 'a message the human sent',
    images: [],
    laterTurns: 0,
    fileChanges: 'none',
    composerEmpty: true,
    draftRev: 0,
    attachmentIds: [],
    ...overrides,
  }
}

/** Composer actions that record what the adoption path did, in order. */
function inputActions(calls, { accepted = true, state = calls.composer } = {}) {
  return {
    setDraft(text) {
      calls.order.push('draft')
      calls.draft = text
      // The real composer answers with a new revision; the adoption read-back
      // compares the draft it wrote, so the fake has to record it.
      if (state !== undefined) {
        state.draft = text
        state.draftRev += 1
      }
    },
    addAttachments(ids) { calls.order.push('attachments'); calls.attachments = ids; return accepted },
  }
}

const options = { timeout: 60_000 }

// ---------------------------------------------------------------------------
// Reading before a permanent action, and re-checking after the wait
// ---------------------------------------------------------------------------

test('retracting a stored image reads it before the command and hands it to the recovery payload', options, async () => {
  const harness = setup()
  const { row, panel, calls, image, data } = harness
  harness.publish(windowWithTurn())

  row.openAction(action({ images: [image] }), false)
  await panel.run('retract')

  assert.equal(calls.order[0], 'read:picture.png', 'the bytes come first: the retraction is permanent')
  assert.deepEqual(calls.commands.map(entry => entry[1]), ['/redo 1'])
  const recovery = panel.operations.snapshot().recovery
  assert.equal(recovery?.text, 'a message the human sent')
  assert.equal(recovery?.files.length, 1, 'the read file survives the command')
  assert.deepEqual(new Uint8Array(await recovery.files[0].arrayBuffer()), data)
  assert.equal(calls.drafts.length, 0, 'nothing is staged until the content is adopted')

  const composer = inputActions(calls)
  panel.adopt(composer, false)

  assert.equal(calls.draft, 'a message the human sent')
  assert.deepEqual([...calls.attachments], ['draft-0'])
  assert.equal(calls.drafts.length, 1)
  // Focus first: the composer's focus() restores the caret it last held, so a
  // draft written before it would leave the caret at the start.
  const focusAt = calls.order.indexOf('focus')
  const draftAt = calls.order.indexOf('draft')
  const attachmentsAt = calls.order.indexOf('attachments')
  assert.ok(focusAt >= 0 && focusAt < draftAt && draftAt < attachmentsAt, calls.order.join(','))
  assert.equal(panel.operations.snapshot().recovery, undefined, 'adopted content leaves the panel')
})

test('retracting with the file restore asks for it in the same command', options, async () => {
  const harness = setup()
  harness.publish(windowWithChanges())
  harness.row.openAction(action({ fileChanges: 'changed' }), false)
  await harness.panel.run('retract-restore')
  assert.deepEqual(harness.calls.commands.map(entry => entry[1]), ['/redo 1 files'])
})

test('an unreadable image stops the retraction before any command runs', options, async () => {
  const harness = setup({ unreadable: true })
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ images: [harness.image] }), false)
  await harness.panel.run('retract')

  assert.equal(harness.calls.commands.length, 0, 'nothing was retracted')
  assert.equal(harness.panel.operations.snapshot().recovery, undefined, 'and nothing was handed back')
  assert.equal(harness.panel.operations.snapshot().feedback?.failure.code, 'attachment')
})

test('a refused retraction shows the host reason and hands nothing back', options, async () => {
  const text = 'redo: the session is still generating; try again once the turn has ended'
  const harness = setup({ result: { kind: 'error', text } })
  harness.publish(windowWithTurn())
  harness.row.openAction(action(), false)
  await harness.panel.run('retract')

  const state = harness.panel.operations.snapshot()
  assert.equal(state.recovery, undefined)
  assert.equal(state.feedback?.tone, 'error')
  assert.equal(state.feedback.failure.message, text, 'the host reason reaches the panel verbatim')
  assert.equal(harness.calls.drafts.length, 0)
})

test('a Turn that starts while the images are being read refuses the retraction', options, async () => {
  const harness = setup({ holdRead: true })
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ images: [harness.image] }), false)

  const running = harness.panel.run('retract')
  // The read is held open; another client starts a Turn. The commit must notice
  // after the await and stop, rather than retract the Turn now in flight.
  harness.session.setRunning(true)
  harness.releaseRead()
  await running

  assert.equal(harness.calls.commands.length, 0, 'no command may run after the running flag moved')
  assert.equal(harness.panel.operations.snapshot().feedback?.failure.code, 'running')
})

test('a retry into a released Session is refused before any command', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ kind: 'retry', images: [harness.image] }), false)

  // The last view released the Session between the click and the run, so there is
  // no live generation to send into.
  harness.release()
  await harness.panel.run('retry')

  assert.equal(harness.calls.commands.length, 0, 'a command into a retired generation must not run')
  assert.equal(harness.panel.operations.snapshot().feedback?.failure.code, 'not-open')
})

test('a span that grows while the images are read asks for confirmation again', options, async () => {
  const harness = setup({ holdRead: true })
  const events = windowWithTurn()
  harness.publish(events)
  // The row saw no later Turn and no tool activity.
  harness.row.openAction(action({ images: [harness.image] }), false)

  const running = harness.panel.run('retract')
  // A new Turn closes while the read is in flight: the confirmed span is stale.
  harness.publish(windowWithSecondTurn())
  harness.releaseRead()
  await running

  const state = harness.panel.operations.snapshot()
  assert.equal(harness.calls.commands.length, 0, 'a stale span must not be retracted')
  assert.equal(state.feedback?.failure.code, 'changed')
  assert.equal(state.pending?.laterTurns, 1, 'the confirmation is refreshed with the new span')
})

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Regenerate: the Host owns the send, so the client never carries the content
// ---------------------------------------------------------------------------

test('a retry asks the Host to regenerate and never reads the images itself', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ kind: 'retry', text: 'retry this picture', images: [harness.image] }), false)
  await harness.panel.run('retry')

  assert.deepEqual(harness.calls.commands.map(entry => entry[1]), ['/redo 1 retry'])
  assert.equal(harness.calls.prompts.length, 0, 'the Host sends the message; no prompt leaves the client')
  assert.equal(harness.calls.reads.length, 0, 'the bytes stay in the attachment store and never travel')
  assert.equal(harness.panel.operations.snapshot().pending, undefined)
})

test('an unreadable image cannot block regeneration: the Host reads its own durable copy', options, async () => {
  const harness = setup({ unreadable: true })
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ kind: 'retry', images: [harness.image] }), false)
  await harness.panel.run('retry')

  assert.deepEqual(harness.calls.commands.map(entry => entry[1]), ['/redo 1 retry'])
  assert.equal(harness.calls.reads.length, 0, 'the client never reads an attachment for a retry')
  assert.equal(harness.panel.operations.snapshot().feedback, undefined, 'no attachment failure can happen here')
})

test('a retry with a file restore is one command, not retract-then-send', options, async () => {
  const harness = setup()
  harness.publish(windowWithChanges())
  harness.row.openAction(action({
    kind: 'retry', text: 'again', images: [harness.image], fileChanges: 'changed',
  }), false)
  await harness.panel.run('retry-restore')

  assert.deepEqual(harness.calls.commands.map(entry => entry[1]), ['/redo 1 retry-files'])
  assert.equal(harness.calls.prompts.length, 0)
  assert.equal(harness.calls.reads.length, 0)
})

test('a retry the Host refuses hands nothing back', options, async () => {
  const text = 'redo: turn 1 has no file snapshots; files changed by terminal commands cannot be restored'
  const harness = setup({ result: { kind: 'error', text } })
  harness.publish(windowWithChanges())
  harness.row.openAction(action({ kind: 'retry', fileChanges: 'changed' }), false)
  await harness.panel.run('retry-restore')

  const state = harness.panel.operations.snapshot()
  assert.equal(state.feedback.failure.message, text)
  // Nothing was rewound, so there is nothing to hand back: claiming recovered
  // content here would tell the user their message had been taken away.
  assert.equal(state.recovery, undefined)
})

test('a retry that rewound without admitting the new message hands the text back', options, async () => {
  const harness = setup({ result: { kind: 'error', text: RETRY_NOT_ADMITTED } })
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ kind: 'retry', text: 'again', images: [harness.image] }), false)
  await harness.panel.run('retry')

  const state = harness.panel.operations.snapshot()
  assert.equal(state.feedback.failure.message, RETRY_NOT_ADMITTED)
  // The rewind happened, so the text has to come back: the payload exists
  // because of that stated outcome, not because an image was read.
  assert.equal(state.recovery?.text, 'again')
  assert.equal(state.recovery?.files.length, 0, 'the bytes were never read here, so the payload is text only')

  const composer = inputActions(harness.calls)
  harness.panel.adopt(composer, false)
  assert.equal(harness.calls.draft, 'again')
  assert.equal(harness.panel.operations.snapshot().recovery, undefined)
})

test('a retry that finds the Session generating is refused before any command', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ kind: 'retry' }), false)
  harness.session.setRunning(true)
  await harness.panel.run('retry')

  assert.equal(harness.calls.commands.length, 0, 'a retry must not be queued behind a running turn')
  assert.equal(harness.panel.operations.snapshot().feedback?.failure.code, 'running')
})

test('text-only retraction and retry do not attempt image reads', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())

  harness.row.openAction(action(), false)
  await harness.panel.run('retract')
  // The retracted text is still unhandled, so a second action must not replace
  // it: dropping it is the user's own decision, not a side effect of a click.
  harness.row.openAction(action({ kind: 'retry' }), false)
  assert.equal(harness.panel.operations.snapshot().pending, undefined, 'unhandled recovery blocks a new action')
  harness.panel.discard()
  harness.row.openAction(action({ kind: 'retry' }), false)
  await harness.panel.run('retry')

  assert.equal(harness.calls.reads.length, 0)
  assert.equal(harness.calls.drafts.length, 0)
  assert.deepEqual(harness.calls.order, ['command:/redo 1', 'command:/redo 1 retry'])
})

test('automatic adoption refuses a draft that moved after the confirmation', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ composerEmpty: true }), false)
  await harness.panel.run('retract')

  // The user typed and cleared the composer while the retraction ran. The
  // revision moved, and moving it withdraws the automatic overwrite for good —
  // even though the composer happens to look empty again.
  harness.calls.composer.draftRev += 3
  const composer = inputActions(harness.calls)
  harness.panel.adopt(composer, true)
  assert.equal(harness.calls.draft, undefined, 'the automatic path must not overwrite a moved draft')
  assert.equal(harness.panel.operations.snapshot().recovery?.text, 'a message the human sent')

  // The explicit click is the user's own decision, so it still adopts.
  harness.panel.adopt(composer, false)
  assert.equal(harness.calls.draft, 'a message the human sent')
  assert.equal(harness.panel.operations.snapshot().recovery, undefined)
})
// ---------------------------------------------------------------------------
// Adoption: the composer boundary
// ---------------------------------------------------------------------------

test('an empty composer at confirmation time marks the payload for automatic adoption', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ composerEmpty: true }), false)
  await harness.panel.run('retract')
  assert.equal(harness.panel.operations.snapshot().recovery?.auto, true)
})

test('a composer that already held content never marks recovery for automatic adoption', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ composerEmpty: false }), false)
  await harness.panel.run('retract')
  assert.equal(harness.panel.operations.snapshot().recovery?.auto, false)
})

test('a refused attachment keeps the recovery payload and says the composer refused it', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action({ images: [harness.image] }), false)
  await harness.panel.run('retract')

  const composer = inputActions(harness.calls, { accepted: false })
  harness.panel.adopt(composer, false)

  const state = harness.panel.operations.snapshot()
  assert.equal(state.recovery?.text, 'a message the human sent', 'the text and files are kept')
  assert.equal(state.recovery?.files.length, 1, 'the refused image is still available for another attempt')
  assert.equal(state.feedback.failure.code, 'attachment-busy')
  // Order is still focus → draft → attachments: the draft was accepted, only
  // the attachment admission failed.
  const order = harness.calls.order
  const focusAt = order.indexOf('focus')
  const draftAt = order.indexOf('draft')
  const draftsAt = order.indexOf('drafts:1')
  const attachAt = order.indexOf('attachments')
  assert.ok(focusAt >= 0 && focusAt < draftAt && draftAt < draftsAt && draftsAt < attachAt, order.join(','))
})

test('discarding the recovered content removes it', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action(), false)
  await harness.panel.run('retract')
  assert.notEqual(harness.panel.operations.snapshot().recovery, undefined)

  harness.panel.discard()
  assert.equal(harness.panel.operations.snapshot().recovery, undefined)
})

test('adoption hands the keyboard to the session composer', options, async () => {
  const harness = setup()
  harness.publish(windowWithTurn())
  harness.row.openAction(action(), false)
  await harness.panel.run('retract')

  harness.panel.adopt(inputActions(harness.calls), false)
  // The scope is the address: `SessionInput` is per Session, and `for(actx)` is
  // how the shipped queue dock resolves the same facade.
  assert.deepEqual(harness.calls.focus, [harness.actx])
})

test('adoption skips focus silently when the session has no scope', options, async () => {
  const harness = setup({ focusable: false })
  harness.publish(windowWithTurn())
  harness.row.openAction(action(), false)
  await harness.panel.run('retract')

  assert.doesNotThrow(() => { harness.panel.adopt(inputActions(harness.calls), false) })
  assert.equal(harness.calls.focus.length, 0)
})

test('opening confirmation with fileChanges === none skips C2 readBytes completely', options, async () => {
  const previousBoot = sandbox.__DSH_REDO_BOOT__
  sandbox.__DSH_REDO_BOOT__ = { schema: 1, snapshotRoot: '/snapshots', pathSeparator: '/' }
  try {
    const harness = setup()
    harness.publish(windowWithTurn())

    harness.row.openAction(action({ fileChanges: 'none' }), false)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(harness.calls.workspaceReads.length, 0, 'plain turns with no tool activity must skip C2 RPC')

    harness.panel.cancel()
    harness.row.openAction(action({ fileChanges: 'unknown' }), false)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(harness.calls.workspaceReads.length > 0, 'spans with tool activity still run C2 query')
  } finally {
    if (previousBoot === undefined) delete sandbox.__DSH_REDO_BOOT__
    else sandbox.__DSH_REDO_BOOT__ = previousBoot
  }
})

test('apply drives SeatPresence purely from slots.inject lifecycle of conversation.chat.user-actions', options, () => {
  const declarations = new Map()
  const registered = new Map()
  const slots = {
    inject(name, factory) {
      const list = declarations.get(name) ?? []
      list.push(factory)
      declarations.set(name, list)
      // Simulate 0.2.2-rc.5 at boot: only turnTail and input.dock are declared.
      if (name !== 'conversation.chat.user-actions') factory()
      return () => {}
    },
    register(definition) {
      const key = `${definition.name}:${definition.id}`
      registered.set(key, definition.inject('session-slot-test'))
      return () => { registered.delete(key) }
    },
  }
  const source = makeSource([])
  const session = { getSnapshot: () => ({ running: false }), subscribe: () => () => {} }
  apply({
    effect() {},
    locale: { register() {} },
    slots,
    sessions: {
      binding: () => ({ session, eventSource: source }),
      retainInfo: () => ({ getSnapshot: () => ({ referenceCount: 1 }), subscribe: () => () => {} }),
      scope: () => undefined,
    },
    conversation: { createDrafts: () => [] },
    remote: { commands: { execute: async () => ({ ok: true, value: { result: { kind: 'success' } } }) } },
  })

  const tailFace = registered.get('conversation.chat.turnTail:redo-actions')
  assert.ok(tailFace, 'turnTail fallback registers on both hosts')
  assert.ok(tailFace.seatPresence, 'turnTail receives SeatPresence')
  assert.equal(tailFace.seatPresence.isActive(), false, '0.2.2-rc.5 without user-actions keeps presence false')
  assert.equal(registered.has('conversation.chat.user-actions:redo-user-actions'), false)

  // Now simulate 0.3.0-rc.1 declaring `conversation.chat.user-actions`.
  const userActionFactories = declarations.get('conversation.chat.user-actions') ?? []
  assert.equal(userActionFactories.length, 1)
  const notifications = []
  const unsub = tailFace.seatPresence.subscribe(() => { notifications.push(tailFace.seatPresence.isActive()) })
  const disposeDeclaration = userActionFactories[0]()

  assert.equal(tailFace.seatPresence.isActive(), true)
  assert.ok(registered.has('conversation.chat.user-actions:redo-user-actions'))
  assert.deepEqual(notifications, [true])

  // Simulate declaration collapse (e.g. renderer unmount / replacement): clean handoff back to turnTail.
  disposeDeclaration()
  assert.equal(tailFace.seatPresence.isActive(), false)
  assert.equal(registered.has('conversation.chat.user-actions:redo-user-actions'), false)
  assert.deepEqual(notifications, [true, false])
  unsub()
})
