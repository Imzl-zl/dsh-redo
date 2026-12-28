/**
 * The page-side index evidence engine.
 *
 * What the panel shows before a permanent action must be the Host's own view of
 * the index — same addresses, same decode, same completeness rule — and it must
 * never turn a failed read into "there are no snapshots". These tests pin exactly
 * those two things, plus the read budget that keeps one confirmation from
 * scanning an unbounded store.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { boundaryRelativePath, indexRelativePath, type StoredSnapshot, type TurnCoverage } from '../src/index-format.ts'
import {
  DEFAULT_LIMITS, queryIndexEvidence, type PageOutcome, type ReadPage,
} from '../src/client/index-evidence.ts'

const OBSERVED: TurnCoverage = {
  observedFromStart: true,
  opaqueTools: [],
  selfRestored: false,
  lateWrites: false,
}

/** A digest for a synthetic path. */
function digestOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * One stored record with a captured pre-state and a proven post-state for
 * `path`. `before` and `after` are content labels; their digests are what the
 * index holds.
 */
function record(
  sessionId: string,
  turn: number,
  path: string | undefined,
  coverage: TurnCoverage = OBSERVED,
  before = `before:${String(path)}`,
  after = `after:${String(path)}`,
): StoredSnapshot {
  return {
    sessionId,
    turn,
    entries: path === undefined ? [] : [{
      path,
      side: { kind: 'file', digest: digestOf(before), size: 1, binary: false },
      at: 1,
      after: { kind: 'file', digest: digestOf(after), size: 1, binary: false },
    }],
    coverage,
  }
}

/** An in-memory store that serves bounded pages, the way the file Remote does. */
function fakeStore(files: ReadonlyMap<string, string>): { readPage: ReadPage, readonly inFlight: { peak: number } } {
  const state = { peak: 0 }
  let live = 0
  const readPage: ReadPage = async (path, offset, length, signal): Promise<PageOutcome> => {
    signal.throwIfAborted()
    live += 1
    state.peak = Math.max(state.peak, live)
    try {
      await Promise.resolve()
      const text = files.get(path)
      if (text === undefined) return { kind: 'missing' }
      const bytes = new TextEncoder().encode(text)
      const data = bytes.subarray(offset, offset + length)
      const eof = offset + data.byteLength >= bytes.byteLength
      return { kind: 'page', offset, data, eof }
    } finally {
      live -= 1
    }
  }
  return { readPage, inFlight: state }
}

/** Build the store a fixture writes: Session boundary plus one index per Turn. */
function store(sessionId: string, records: readonly StoredSnapshot[], boundary?: { retainedFromTurn: number }): Map<string, string> {
  const files = new Map<string, string>()
  for (const stored of records) files.set(indexRelativePath(sessionId, stored.turn), JSON.stringify(stored))
  if (boundary !== undefined) {
    files.set(boundaryRelativePath(sessionId), JSON.stringify({
      version: 1, sessionId, retainedFromTurn: boundary.retainedFromTurn,
    }))
  }
  return files
}

/** A query over one span of a synthetic store. */
async function query(files: ReadonlyMap<string, string>, options: {
  readonly sessionId?: string
  readonly fromTurn?: number
  readonly throughTurn?: number
  readonly limits?: Parameters<typeof queryIndexEvidence>[0]['limits']
  readonly signal?: AbortSignal
  readonly now?: () => number
} = {}) {
  const { readPage } = fakeStore(files)
  return await queryIndexEvidence({
    sessionId: options.sessionId ?? 'session-1',
    fromTurn: options.fromTurn ?? 1,
    throughTurn: options.throughTurn ?? 1,
    readPage,
    signal: options.signal ?? new AbortController().signal,
    ...options.limits === undefined ? {} : { limits: options.limits },
    ...options.now === undefined ? {} : { now: options.now },
  })
}

test('a complete span with captured paths is available, and counts distinct paths', async () => {
  const files = store('session-1', [
    record('session-1', 1, '/work/a.txt'),
    record('session-1', 2, '/work/b.txt'),
    // The same path in two Turns is one candidate, not two. Turn 3's captured
    // pre-state is what Turn 1 left behind, so the chain is continuous.
    record('session-1', 3, '/work/a.txt', OBSERVED, 'after:/work/a.txt', 'after:/work/a.txt:2'),
  ])
  const evidence = await query(files, { fromTurn: 1, throughTurn: 3 })
  assert.equal(evidence.state, 'available')
  assert.equal(evidence.candidates, 2)
  assert.deepEqual(evidence.integrity, { kind: 'complete' })
})

test('the path preview groups captured paths by what the index alone can promise', async () => {
  const session = 'session-1'
  const file = (content: string) => ({ kind: 'file' as const, digest: digestOf(content), size: 1, binary: false })
  const snapshot: StoredSnapshot = {
    sessionId: session,
    turn: 1,
    entries: [
      { path: '/work/keep.txt', at: 1, side: file('keep-before'), after: file('keep-after') },
      { path: '/work/created.txt', at: 1, side: { kind: 'absent' }, after: file('created') },
      { path: '/work/legacy.txt', at: 1, side: file('legacy') },
      { path: '/work/chain.txt', at: 1, side: file('chain-before'), after: { kind: 'unknown', reason: 'chain-broken' } },
      { path: '/work/large.txt', at: 1, side: { kind: 'masked', reason: 'large' } },
    ],
    unrestorable: [{ path: '/remote/app.txt', reason: 'exec-host' }],
    coverage: OBSERVED,
  }
  const evidence = await query(store(session, [snapshot]))
  assert.equal(evidence.state, 'partial')
  assert.equal(evidence.candidates, 2)
  assert.deepEqual(evidence.paths, [
    { path: '/work/keep.txt', outcome: 'restore' },
    { path: '/work/created.txt', outcome: 'remove' },
    { path: '/work/legacy.txt', outcome: 'unverified' },
    { path: '/work/chain.txt', outcome: 'unverified' },
    { path: '/work/large.txt', outcome: 'blocked', reason: 'masked' },
    { path: '/remote/app.txt', outcome: 'blocked', reason: 'exec-host' },
  ])
})

test('a legacy capture previews its paths as unverified, while a plain Turn has none', async () => {
  const legacy: StoredSnapshot = {
    sessionId: 'session-1',
    turn: 1,
    entries: [{
      path: '/work/legacy.txt',
      side: { kind: 'file', digest: digestOf('before'), size: 1, binary: false },
      at: 1,
    }],
    coverage: OBSERVED,
  }
  const unverified = await query(store('session-1', [legacy]))
  assert.equal(unverified.state, 'no-snapshot')
  assert.equal(unverified.reason, 'unverified')
  assert.deepEqual(unverified.paths, [{ path: '/work/legacy.txt', outcome: 'unverified' }])

  const plain = await query(store('session-1', [record('session-1', 1, undefined)]))
  assert.equal(plain.state, 'no-snapshot')
  assert.equal(plain.reason, 'plain')
  assert.equal(plain.paths, undefined)
})

test('a legacy index without a proven post-turn state is not a restore candidate', async () => {
  const legacy: StoredSnapshot = {
    sessionId: 'session-1',
    turn: 1,
    entries: [{
      path: '/work/legacy.txt',
      side: { kind: 'file', digest: digestOf('before'), size: 1, binary: false },
      at: 1,
    }],
    coverage: OBSERVED,
  }
  const alone = await query(store('session-1', [legacy]))
  assert.equal(alone.state, 'no-snapshot')
  assert.equal(alone.reason, 'unverified')
  assert.equal(alone.candidates, 0)
  assert.match(alone.detail ?? '', /post-turn state/u)

  const mixed = await query(store('session-1', [legacy, record('session-1', 2, '/work/proven.txt')]), { throughTurn: 2 })
  assert.equal(mixed.state, 'partial')
  assert.equal(mixed.candidates, 1, 'only the path with a proven post-state counts')
})

test('unusable paths prevent clean and strict results even when the turn was observed', async () => {
  const session = 'session-1'
  const masked: StoredSnapshot = {
    ...record(session, 1, undefined),
    entries: [{ path: '/large', at: 1, side: { kind: 'masked', reason: 'large' } }],
  }
  const remote: StoredSnapshot = {
    ...record(session, 1, undefined),
    unrestorable: [{ path: '/remote', reason: 'exec-host' }],
  }
  for (const blocked of [masked, remote]) {
    const alone = await query(store(session, [blocked]))
    assert.equal(alone.state, 'no-snapshot')
    assert.equal(alone.reason, 'unrestorable')
    const mixed = await query(store(session, [blocked, record(session, 2, '/local')]), { throughTurn: 2 })
    assert.equal(mixed.state, 'partial')
    assert.equal(mixed.candidates, 1)
  }
  const later = await query(store(session, [masked, record(session, 2, '/large')]), { throughTurn: 2 })
  assert.equal(later.candidates, 0, 'a later copy cannot replace a masked earliest state')
})

test('a readable span with no captures says why, and distinguishes plain text from tools', async () => {
  const plain = await query(store('session-1', [record('session-1', 1, undefined)]))
  assert.equal(plain.state, 'no-snapshot')
  assert.equal(plain.reason, 'plain')
  assert.match(plain.detail ?? '', /no file changes/u)

  const shell = await query(store('session-1', [
    record('session-1', 1, undefined, { ...OBSERVED, opaqueTools: ['pwsh'] }),
  ]))
  assert.equal(shell.state, 'no-snapshot')
  assert.equal(shell.reason, 'tools-without-capture')
  assert.deepEqual(shell.opaqueTools, ['pwsh'])
  assert.match(shell.detail ?? '', /terminal command/u, 'an opaque tool is not "nothing changed"')
})

test('known candidates beside an unprovable Turn are partial, not available', async () => {
  const files = store('session-1', [
    record('session-1', 1, '/work/a.txt'),
    record('session-1', 2, undefined, { ...OBSERVED, opaqueTools: ['pwsh'] }),
  ])
  const evidence = await query(files, { fromTurn: 1, throughTurn: 2 })
  assert.equal(evidence.state, 'partial')
  assert.equal(evidence.candidates, 1)
  assert.equal(evidence.integrity.kind, 'unknown')
  assert.deepEqual(evidence.opaqueTools, ['pwsh'])
  assert.match(evidence.detail ?? '', /pwsh/u)
})

test('a corrupt index beside candidates is partial and keeps the counts', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  files.set(indexRelativePath('session-1', 2), '{not json')
  const evidence = await query(files, { fromTurn: 1, throughTurn: 2 })
  assert.equal(evidence.state, 'partial')
  assert.equal(evidence.candidates, 1)
  assert.equal(evidence.integrity.kind, 'corrupt')
})

test('a corrupt index with zero candidates preserves integrity.kind === corrupt', async () => {
  const files = new Map<string, string>([
    [indexRelativePath('session-1', 1), '{not json'],
  ])
  const evidence = await query(files, { fromTurn: 1, throughTurn: 1 })
  assert.equal(evidence.state, 'unknown')
  assert.equal(evidence.candidates, 0)
  assert.equal(evidence.integrity.kind, 'corrupt')
})

test('a missing index is a query that saw too little: unknown, never "no snapshot"', async () => {
  const files = store('session-1', [record('session-1', 2, undefined)])
  const evidence = await query(files, { fromTurn: 1, throughTurn: 2 })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /cannot prove/u)
})

test('a swept span is explained by the boundary and reported as partial', async () => {
  const files = store('session-1', [
    record('session-1', 1, undefined),
    record('session-1', 4, '/work/late.txt'),
  ], { retainedFromTurn: 3 })
  const evidence = await query(files, { fromTurn: 1, throughTurn: 4 })
  assert.equal(evidence.state, 'partial')
  assert.equal(evidence.candidates, 1)
  assert.equal(evidence.integrity.kind, 'swept')
  assert.match(evidence.detail ?? '', /reclaimed by retention/u)
})

test('a refused read is unknown with the transport reason', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  const readPage: ReadPage = async (path) => (path.endsWith('1.json')
    ? { kind: 'denied', detail: 'session ACL refused the read' }
    : { kind: 'missing' })
  const evidence = await queryIndexEvidence({
    sessionId: 'session-1', fromTurn: 1, throughTurn: 1, readPage, signal: new AbortController().signal,
  })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /session ACL refused/u)
})

test('the count budget bounds one query before it reads anything', async () => {
  let reads = 0
  const readPage: ReadPage = async () => { reads += 1; return { kind: 'missing' } }
  const evidence = await queryIndexEvidence({
    sessionId: 'session-1', fromTurn: 1, throughTurn: 200, readPage, signal: new AbortController().signal,
  })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /read budget/u)
  assert.equal(reads, 0, 'the range is refused before a single page is fetched')
})

test('an index above the per-file cap is unknown, and its bytes are not decoded', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  const evidence = await query(files, { limits: { maxIndexBytes: 8 } })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /exceeds/u)
})

test('a page that moves under the read is unknown, not a truncated record', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  const real: ReadPage = fakeStore(files).readPage
  const readPage: ReadPage = async (path, offset, length, signal) => {
    const page = await real(path, offset, length, signal)
    // A file that grew or was replaced between pages answers a different offset.
    return page.kind === 'page' && offset > 0 ? { ...page, offset: offset - 1 } : page
  }
  const evidence = await queryIndexEvidence({
    sessionId: 'session-1',
    fromTurn: 1,
    throughTurn: 1,
    readPage,
    signal: new AbortController().signal,
    limits: { pageBytes: 16 },
  })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /answered offset/u)
})

test('a past deadline stops the query instead of reading a large span', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  let clock = 0
  const evidence = await query(files, {
    limits: { deadlineMs: 1 },
    now: () => { clock += 10; return clock },
  })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /read budget/u)
})

test('a cancelled query reports cancellation rather than a snapshot answer', async () => {
  const files = store('session-1', [record('session-1', 1, '/work/a.txt')])
  const controller = new AbortController()
  controller.abort()
  const evidence = await query(files, { signal: controller.signal })
  assert.equal(evidence.state, 'unknown')
  assert.match(evidence.detail ?? '', /cancelled/u)
})

test('the default budget reads at most four indexes at once', async () => {
  const records = Array.from({ length: 8 }, (_, index) => record('session-1', index + 1, `/work/${String(index)}.txt`))
  const files = store('session-1', records)
  const fake = fakeStore(files)
  const evidence = await queryIndexEvidence({
    sessionId: 'session-1',
    fromTurn: 1,
    throughTurn: 8,
    readPage: fake.readPage,
    signal: new AbortController().signal,
  })
  assert.equal(evidence.state, 'available')
  assert.ok(fake.inFlight.peak <= DEFAULT_LIMITS.concurrency, `peak concurrency ${String(fake.inFlight.peak)}`)
})
