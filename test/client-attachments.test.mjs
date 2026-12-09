/**
 * Exercise the registered browser actions against the complete-reference image
 * read API and the Host command that performs the retraction.
 *
 * Two orderings are the whole point of this file:
 *
 * - the bytes are read **before** the command, because a retraction is
 *   permanent — an image that can no longer be read has to stop the click while
 *   the message is still there;
 * - the composer drafts are minted **after** the command succeeded, because a
 *   refused retraction must not leave an upload staged for a message that is
 *   still in the conversation.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// Compile the actual browser entry without mounting React. Capture its slot's
// injected actions; only the Host services and composer boundary are replaced.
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
runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  require(name) {
    if (name === 'react' || name === 'react/jsx-runtime') return {}
    throw new Error(`unexpected runtime dependency: ${name}`)
  },
  File, Uint8Array, btoa, setTimeout,
  crypto: { randomUUID },
})
const { apply } = module.exports

/**
 * Mount the browser entry over stand-in Host services.
 * @param options - make the stored image unreadable, what the command Remote
 *   should answer with, whether the Session resolves a scope, and whether the
 *   prompt is refused.
 * @returns the injected actions, and every boundary call in the order it happened.
 */
function setup({
  unreadable = false,
  result = { kind: 'success' },
  transport,
  focusable = true,
  promptFailure,
} = {}) {
  const data = Uint8Array.of(0, 1, 127, 128, 254, 255)
  const image = {
    attachmentId: `image-${randomUUID()}`,
    mediaType: 'image/png', bytes: data.length, width: 2, height: 1,
    name: 'picture.png', originalDimensions: { width: 4, height: 2 },
  }
  const calls = { order: [], reads: [], commands: [], drafts: [], prompts: [], focus: [] }
  const session = {
    getSnapshot: () => ({ running: false }),
    // `SessionFace` publishes a running-state store; the redo actions subscribe
    // to it eagerly now that a re-materialized Session has to be re-bound.
    subscribe: () => () => {},
    async readAttachment(attachment) {
      calls.order.push(`read:${String(attachment.name)}`)
      calls.reads.push(attachment)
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
  }
  const conversation = {
    createDrafts(id, files, uploadImages) {
      calls.order.push(`drafts:${String(files.length)}`)
      calls.drafts.push({ id, files, uploadImages })
      return files.map((_, index) => ({ id: `draft-${index}` }))
    },
    // The per-Session input facade: the only public route to `SessionInput`.
    input: { for: (actx) => ({ focus() { calls.focus.push(actx) } }) },
  }
  const actx = { get: (name) => (name === 'conversation' ? conversation : undefined) }
  let injected
  const sessionId = `session-${randomUUID()}`
  apply({
    effect() {},
    locale: { getLocale: () => ({ active: 'zh' }) },
    slots: {
      inject(_name, factory) { factory() },
      register(definition) { injected = definition.inject(sessionId) },
    },
    // `SessionBinding.eventSource` is a required field of the Host contract, so
    // the stand-in carries an empty window rather than omitting it; the
    // retention publication is what tells the plugin a Session was replaced, so
    // it is modelled too instead of left out.
    sessions: {
      binding: () => ({
        session,
        eventSource: {
          getSnapshot: () => ({ entries: [] }),
          subscribe: () => () => {},
        },
      }),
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
  assert.ok(injected, 'the production user slot must register its actions')
  return { actions: injected, calls, image, data, sessionId, actx }
}

const options = { timeout: 60_000 }

test('retracting a stored image reads it before the command and stages it after', options, async () => {
  const { actions, calls, image, data, sessionId } = setup()
  const result = await actions.retract(9, [image], false)

  assert.equal(result.ok, true, 'a readable stored image must not report attachment failure')
  // The order is the contract: read first (a permanent retraction needs its
  // content back), command second, drafts last (a refusal must stage nothing).
  assert.deepEqual(calls.order, ['read:picture.png', 'command:/redo 9', 'drafts:1'])
  assert.equal(calls.reads[0], image, 'readAttachment receives the complete reference unchanged')
  assert.deepEqual(Array.from(result.draftIds), ['draft-0'])
  assert.equal(calls.drafts[0].id, sessionId)
  assert.equal(calls.drafts[0].uploadImages, true)
  const [file] = calls.drafts[0].files
  assert.equal(file.name, image.name)
  assert.equal(file.type, image.mediaType)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), data)
  const [commandSession, line, attachments] = calls.commands[0]
  assert.equal(commandSession, sessionId)
  assert.equal(line, '/redo 9')
  assert.equal(attachments.length, 0)
})

test('retracting with the file restore asks for it in the same command', options, async () => {
  const { actions, calls, image } = setup()
  const result = await actions.retract(9, [image], true)

  assert.equal(result.ok, true)
  assert.equal(calls.commands[0][1], '/redo 9 files')
})

test('an unreadable image stops the retraction before any command runs', options, async () => {
  const { actions, calls, image } = setup({ unreadable: true })
  const result = await actions.retract(9, [image], false)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'attachment')
  assert.deepEqual(calls.order, ['read:picture.png'], 'nothing was retracted and nothing was staged')
  assert.equal(calls.commands.length, 0)
  assert.equal(calls.drafts.length, 0)
})

test('a refused retraction creates no composer drafts', options, async () => {
  const text = 'redo: the session is still generating; retract once the turn has ended'
  const { actions, calls, image } = setup({ result: { kind: 'error', text } })
  const result = await actions.retract(9, [image], false)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'rejected')
  assert.equal(result.message, text, 'the host reason reaches the row verbatim')
  assert.deepEqual(calls.order, ['read:picture.png', 'command:/redo 9'], 'no drafts for a refused click')
  assert.equal(calls.drafts.length, 0)
})

test('retrying a stored image sends its bytes with the original text and metadata', options, async () => {
  const { actions, calls, image, data } = setup()
  const text = 'retry this picture'
  const result = await actions.resend(9, [
    { type: 'text', text }, { type: 'image', attachment: image },
  ])

  assert.equal(result.ok, true, 'a readable stored image must reach the prompt')
  assert.equal(calls.reads[0], image, 'retry uses the same complete-reference read API as retract')
  const [parts, mode, signal, requestId] = calls.prompts[0]
  assert.deepEqual(JSON.parse(JSON.stringify(parts)), [
    { type: 'text', text },
    { type: 'image', mediaType: image.mediaType, data: Buffer.from(data).toString('base64'), name: image.name },
  ])
  assert.equal(mode, 'queue')
  assert.equal(signal, undefined)
  assert.match(requestId, /^redo:9:[\da-f-]+$/)
})

test('an unreadable image prevents retry from submitting partial content', options, async () => {
  const { actions, calls, image } = setup({ unreadable: true })
  const result = await actions.resend(9, [{ type: 'text', text: 'keep the image' }, { type: 'image', attachment: image }])

  assert.equal(result.ok, false)
  assert.equal(result.code, 'attachment')
  assert.equal(calls.prompts.length, 0)
})

test('text-only retraction and retry do not attempt image reads', options, async () => {
  const { actions, calls } = setup()
  assert.equal((await actions.retract(9, [], false)).ok, true)
  assert.equal((await actions.resend(9, [{ type: 'text', text: 'plain text' }])).ok, true)
  assert.equal(calls.reads.length, 0)
  assert.equal(calls.drafts.length, 0)
  assert.deepEqual(calls.order, ['command:/redo 9', 'prompt'])
  assert.equal(calls.commands.length, 1)
  assert.equal(calls.prompts.length, 1)
})

test('the file restore reports the counts the host printed', options, async () => {
  const { actions, calls } = setup({
    result: { kind: 'success', text: 'redo: restored 2, removed 0, skipped 1; demo.txt: missing' },
  })
  const outcome = await actions.restoreFiles(9)

  assert.deepEqual(
    { ...outcome },
    { ok: true, restored: 2, removed: 0, skipped: 1 },
    'the trailing detail is not part of the counts',
  )
  assert.equal(calls.commands[0][1], '/redo 9 restore')
})

test('a refused file restore passes the host verdict through instead of inventing one', options, async () => {
  // The handler tells "this turn changed no files" apart from "the command is
  // not registered"; flattening both into a missing-command error told the user
  // the plugin was not loaded while it was running.
  const text = 'redo: turn 9 changed no files this plugin recorded'
  const { actions } = setup({ result: { kind: 'error', text } })
  const outcome = await actions.restoreFiles(9)

  assert.deepEqual({ ...outcome }, { ok: false, code: 'rejected', message: text })
})

test('a transport failure while restoring keeps the RPC message', options, async () => {
  const { actions } = setup({ transport: { ok: false, error: { message: 'carrier stopped' } } })
  const outcome = await actions.restoreFiles(9)

  assert.deepEqual({ ...outcome }, { ok: false, code: 'rejected', message: 'carrier stopped' })
})

// ---------------------------------------------------------------------------
// Regenerate with the file restore: one retraction, then one ordinary send
// ---------------------------------------------------------------------------

test('regenerating with the file restore retracts first and then sends the same content', options, async () => {
  const { actions, calls, image, data } = setup()

  const result = await actions.resend(9, [
    { type: 'text', text: 'again' }, { type: 'image', attachment: image },
  ], true)

  assert.equal(result.ok, true)
  // The command is the only place a strict file restore exists, so the click
  // runs it first and sends only after it agreed. Reading the image happens
  // before that: a retraction is permanent, so its bytes have to be in hand.
  assert.deepEqual(calls.order, ['read:picture.png', 'command:/redo 9 files', 'prompt'])
  const [parts, mode, signal, requestId] = calls.prompts[0]
  assert.equal(mode, 'queue')
  assert.equal(signal, undefined)
  // The conversation is already rewound, so the send is an ordinary message: a
  // `redo:` id here would make the Host rewind the replacement it just wrote.
  assert.equal(requestId, undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(parts)), [
    { type: 'text', text: 'again' },
    { type: 'image', mediaType: image.mediaType, data: Buffer.from(data).toString('base64'), name: image.name },
  ])
})

test('a refused file restore sends nothing at all', options, async () => {
  const text = 'redo: turn 9 has no file snapshots; files changed by terminal commands cannot be restored'
  const { actions, calls } = setup({ result: { kind: 'error', text } })

  const result = await actions.resend(9, [{ type: 'text', text: 'again' }], true)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'rejected')
  assert.equal(result.message, text, 'the Host reason reaches the row verbatim')
  assert.equal(calls.prompts.length, 0, 'a restore that could not happen must not send a new prompt')
  assert.deepEqual(calls.order, ['command:/redo 9 files'])
})

test('a send that fails after the retraction hands the content back as drafts', options, async () => {
  const { actions, calls, image } = setup({ promptFailure: 'carrier stopped' })

  const result = await actions.resend(9, [
    { type: 'text', text: 'again' }, { type: 'image', attachment: image },
  ], true)

  assert.equal(result.ok, false)
  assert.equal(result.code, 'rejected')
  assert.equal(result.message, 'carrier stopped')
  // The bytes were read once, before the retraction; the drafts are minted from
  // that same read, because the message they belonged to is already gone.
  assert.equal(calls.reads.length, 1)
  assert.deepEqual(Array.from(result.draftIds), ['draft-0'])
  assert.deepEqual(calls.order, ['read:picture.png', 'command:/redo 9 files', 'prompt', 'drafts:1'])
  const [file] = calls.drafts[0].files
  assert.equal(file.name, image.name)
  assert.equal(file.type, image.mediaType)
})

// ---------------------------------------------------------------------------
// The composer focus handoff
// ---------------------------------------------------------------------------

test('focusComposer hands the keyboard to the session composer', options, () => {
  const { actions, calls, actx } = setup()

  actions.focusComposer()

  // The scope is the address: `SessionInput` is per Session, and `for(actx)` is
  // how the shipped queue dock resolves the same facade.
  assert.deepEqual(calls.focus, [actx])
})

test('focusComposer skips silently when the session has no scope', options, () => {
  const { actions, calls } = setup({ focusable: false })

  assert.doesNotThrow(() => { actions.focusComposer() })
  assert.equal(calls.focus.length, 0)
})
