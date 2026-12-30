/**
 * The page's C2 read path.
 *
 * What these pin: the page only ever addresses what the Host told it to address,
 * a Session-scoped read is authorized once per query and reused, and every way the
 * read can fail is a refusal the evidence engine turns into `unknown` rather than
 * a silent "no snapshots".
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { BOOT_GLOBAL } from '../src/boot.ts'
import { indexRelativePath, boundaryRelativePath } from '../src/index-format.ts'
import {
  bootOf, currentBootInfo, evidenceReadPage, makeReadPage, storePath, turnSpan, workspaceFilesOf,
  type WorkspaceFilesFace,
} from '../src/client/index-source.ts'
import type { SurfaceEventLike } from '../src/client/intervals.ts'

/** A window: `turn/start` .. `turn/end` per Turn, with one user message in Turn 1. */
function window(turns: readonly number[]): SurfaceEventLike[] {
  const events: SurfaceEventLike[] = []
  let seq = 0
  for (const turn of turns) {
    events.push({ type: 'turn/start', seq: seq++, data: { turn } })
    events.push({ type: 'user/message', seq: seq++, data: { turn, step: 1 } })
    events.push({ type: 'turn/end', seq: seq++, data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

test('the page only reads what the Host addressed: boot data, root, separator', () => {
  assert.equal(bootOf(undefined), null)
  assert.equal(bootOf({ schema: 9 }), null)
  const parsed = bootOf({ schema: 1, snapshotRoot: 'C:\\store', pathSeparator: '\\' })
  assert.equal(parsed?.snapshotRoot, 'C:\\store')

  const win = { schema: 1 as const, snapshotRoot: 'C:\\store', pathSeparator: '\\' as const }
  assert.equal(storePath(win, indexRelativePath('a/b', 3)), `C:\\store\\index\\a%2Fb\\3.json`)
  const posix = { schema: 1 as const, snapshotRoot: '/srv/store', pathSeparator: '/' as const }
  assert.equal(storePath(posix, boundaryRelativePath('a b')), '/srv/store/index/a%20b/boundary.json')
  // A trailing separator on the root must not double up.
  assert.equal(storePath({ ...posix, snapshotRoot: '/srv/store/' }, 'index/x/1.json'), '/srv/store/index/x/1.json')
  assert.equal(storePath({ ...posix, snapshotRoot: null }, 'index/x/1.json'), null)
})

test('the live global is read, and nothing else is imported from it', () => {
  const boot = globalThis as Record<string, unknown>
  boot[BOOT_GLOBAL] = { schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/' }
  try {
    assert.equal(currentBootInfo()?.snapshotRoot, '/srv/store')
    boot[BOOT_GLOBAL] = 'not this plugin’s value'
    assert.equal(currentBootInfo(), null)
  } finally {
    delete boot[BOOT_GLOBAL]
  }
  assert.equal(currentBootInfo(), null)
})

test('the span is the message\'s Turn through the last closed Turn', () => {
  const events = window([1, 2, 3])
  assert.deepEqual(turnSpan(events, 1), { fromTurn: 1, throughTurn: 3 })
  // A seq outside the window cannot name a Turn.
  assert.equal(turnSpan(events, 99), undefined)
  // No closed Turn yet: a confirmation must not guess an upper bound.
  const open = window([1]).filter(event => event.type !== 'turn/end')
  assert.equal(turnSpan(open, 1), undefined)
})

test('every page names the Session and the Host\'s own path', async () => {
  const sessions: string[] = []
  const files: WorkspaceFilesFace = {
    async readBytes(sessionId, path, options, signal) {
      signal.throwIfAborted()
      sessions.push(sessionId)
      paths.push(path)
      const offset = options.range?.offset ?? 0
      return { ok: true, value: { offset, data: new TextEncoder().encode('{"x":1}'), eof: true } }
    },
  }
  const paths: string[] = []
  const readPage = makeReadPage(files, 'session-1', { schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/' })
  const signal = new AbortController().signal
  const first = await readPage(indexRelativePath('session-1', 1), 0, 16, signal)
  const second = await readPage(indexRelativePath('session-1', 2), 0, 16, signal)
  assert.equal(first.kind, 'page')
  assert.equal(first.kind === 'page' && second.kind === 'page', true)
  // The Remote authorizes per call, so the Session id travels with every page.
  assert.deepEqual(sessions, ['session-1', 'session-1'])
  assert.deepEqual(paths, [
    '/srv/store/index/session-1/1.json',
    '/srv/store/index/session-1/2.json',
  ])
})

test('normalizes a Blob returned by the browser binary transport', async () => {
  const files: WorkspaceFilesFace = {
    async readBytes() {
      return { ok: true, value: { offset: 0, data: new Blob([Uint8Array.of(1, 2, 3)]), eof: true } }
    },
  }
  const page = await makeReadPage(files, 'session-blob', {
    schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/',
  })('index/session-blob/1.json', 0, 16, new AbortController().signal)
  assert.deepEqual(page, { kind: 'page', offset: 0, data: Uint8Array.of(1, 2, 3), eof: true })
})

test('a missing file is missing, and anything else is a refusal with its reason', async () => {
  const notFound: WorkspaceFilesFace = {
    async readBytes() { return { ok: false, error: { code: 'workspace-file/not-found', message: 'gone' } } },
  }
  const refused: WorkspaceFilesFace = {
    async readBytes() { return { ok: false, error: { code: 'workspace-file/outside', message: 'outside the workspace' } } },
  }
  const boot = { schema: 1 as const, snapshotRoot: '/srv/store', pathSeparator: '/' as const }
  const signal = new AbortController().signal
  assert.deepEqual(await makeReadPage(notFound, 's', boot)('index/s/1.json', 0, 8, signal), { kind: 'missing' })
  const denied = await makeReadPage(refused, 's', boot)('index/s/1.json', 0, 8, signal)
  assert.equal(denied.kind, 'denied')
  assert.match(denied.kind === 'denied' ? denied.detail : '', /outside the workspace/u)
})

test('without a store root or a file service, every page is a refusal', async () => {
  const boot = { schema: 1 as const, snapshotRoot: null, pathSeparator: '/' as const }
  const signal = new AbortController().signal
  const noRoot = evidenceReadPage(undefined, 's', boot)
  assert.equal(noRoot.available, false)
  assert.equal((await noRoot.readPage('index/s/1.json', 0, 8, signal)).kind, 'denied')

  const files: WorkspaceFilesFace = {
    async readBytes() { return { ok: true, value: { offset: 0, data: new Uint8Array(), eof: true } } },
  }
  const noService = evidenceReadPage(undefined, 's', { schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/' })
  assert.equal(noService.available, false)
  const withService = evidenceReadPage(files, 's', { schema: 1, snapshotRoot: '/srv/store', pathSeparator: '/' })
  assert.equal(withService.available, true)
})

test('the file namespace is resolved across both cordis associated-key spellings', () => {
  const face: WorkspaceFilesFace = {
    async readBytes() { return { ok: true, value: { offset: 0, data: new Uint8Array(), eof: true } } },
  }
  const services = new Map<string, unknown>([['remote:workspaceFiles', face]])
  assert.equal(workspaceFilesOf(services), undefined, 'no protocol descriptor cannot authorize a guess')
  const describe = (wire: string) => services.set('typert', {
    remotes: new Map([['workspaceFiles/readBytes', { parameters: [{}, { wire }, {}] }]]),
  })
  assert.equal(workspaceFilesOf(describe('unexpected')), undefined)
  assert.equal(
    workspaceFilesOf(describe('path')),
    face,
    'DSH 0.4+ registers the colon key',
  )
  services.delete('remote:workspaceFiles')
  services.set('remote.workspaceFiles', face)
  assert.equal(
    workspaceFilesOf(services),
    face,
    'DSH 0.3 (cordis 4.2.1) registers the dotted key',
  )
  assert.equal(workspaceFilesOf({ get: () => undefined }), undefined, 'a composition without that Remote is "absent"')
  assert.equal(workspaceFilesOf({}), undefined, 'a context without get is the same absent answer')
})


