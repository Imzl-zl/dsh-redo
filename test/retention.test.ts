/**
 * Retention net.
 *
 * Snapshots are the only thing that makes a rewind safe, so the policy has to
 * be exact in both directions: it must eventually free the disk, and it must
 * never delete a snapshot the user can still reach. The failure that matters is
 * the second one — a sweep that is one Turn too eager silently turns 「撤回并恢复
 * 文件」 into a no-op for the message right above the one being retracted.
 *
 * Both bounds are configurable, and each is pinned separately: `keepTurns`
 * bounds how far back a rewind reaches, `keepDays` bounds how long a Session
 * nobody reopened stays. A shared digest must survive while any live index still
 * names it, which is why copies are swept last, from the survivors.
 *
 * Two things are also pinned because they are the failure modes a sweep has that
 * no test of the policy itself would catch:
 *
 * - a Session is judged on **its own** surviving indexes. The survivor set also
 *   holds every other Session's files, so consulting its size made an emptied
 *   Session's fate depend on who else was on disk;
 * - a digest held by a Turn that has **not closed yet** is protected through
 *   `keep`. Its index is written when the Turn ends, so the sweep can run in the
 *   window where the copy exists but nothing on disk names it.
 */

import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveConfig, Config } from '../src/index.ts'
import {
  CaptureLedger, listSessions, listTurns, readBoundary, readSnapshotRange, readTurnSnapshot, sweepRetention, TurnCapture,
} from '../src/record.ts'
import { capturePath, readCopy, type StoreConfig } from '../src/snapshot.ts'
import { coverage, OBSERVED } from './support/coverage.ts'

/** A throwaway store for one test. */
async function store(): Promise<{ config: StoreConfig, cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-retention-'))
  return {
    config: { root: join(root, 'store'), maxBytes: 1024 * 1024 },
    cleanup: async () => { await rm(root, { recursive: true, force: true }) },
  }
}

/**
 * Record one Turn whose single path holds `content`.
 * @param config - store root.
 * @param turn - Turn number.
 * @param content - file content the Turn captured.
 * @param sessionId - owning Session.
 */
async function recordTurn(
  config: StoreConfig,
  turn: number,
  content: string,
  sessionId = 'session-retention',
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-redo-retention-src-'))
  const file = join(directory, 'file.txt')
  await writeFile(file, content)
  const capture = new TurnCapture(config, sessionId, turn, () => {})
  capture.capture(file)
  await capture.settled()
  await capture.close(OBSERVED)
  await rm(directory, { recursive: true, force: true })
}

test('keepTurns bounds how far back a rewind reaches, keeping the newest', async () => {
  const f = await store()
  try {
    for (let turn = 1; turn <= 5; turn += 1) await recordTurn(f.config, turn, `content ${String(turn)}`)

    const report = await sweepRetention(f.config, { keepTurns: 2, keepDays: 3650 })
    assert.deepEqual(await listTurns(f.config, 'session-retention'), [4, 5], 'the two newest survive')
    assert.equal(report.expiredTurns, 3)
    // The newest snapshot still restores its own captured bytes.
    const newest = await readTurnSnapshot(f.config, 'session-retention', 5)
    assert.equal(newest?.entries[0]?.side.kind, 'file')
  } finally {
    await f.cleanup()
  }
})

test('a reclaimed Turn is reported as swept, not silently dropped from the merge', async () => {
  const f = await store()
  try {
    for (let turn = 1; turn <= 3; turn += 1) await recordTurn(f.config, turn, `content ${String(turn)}`)
    const report = await sweepRetention(f.config, { keepTurns: 1, keepDays: 3650 })
    assert.equal(report.expiredTurns, 2)

    // The boundary is persisted before the indexes are deleted, so a reader can
    // tell "this Turn was reclaimed" from "this Turn changed nothing".
    assert.deepEqual(await readBoundary(f.config, 'session-retention'), {
      version: 1,
      sessionId: 'session-retention',
      retainedFromTurn: 3,
    })
    assert.deepEqual(await listTurns(f.config, 'session-retention'), [3])
    const range = await readSnapshotRange(f.config, 'session-retention', 1, 3)
    assert.equal(range.integrity.kind, 'swept')
    assert.deepEqual(range.snapshots.map(stored => stored.turn), [3], 'the surviving span is still readable')
  } finally {
    await f.cleanup()
  }
})

test('a session idle past keepDays is swept even when it is under the turn cap', async () => {
  const f = await store()
  try {
    await recordTurn(f.config, 1, 'old content')
    const now = Date.now()
    // 90 days later with a 30 day policy: nothing about this Session is usable.
    const report = await sweepRetention(f.config, { keepTurns: 100, keepDays: 30 }, now + 90 * 24 * 60 * 60 * 1000)
    assert.equal(report.agedTurns, 1, 'the aged Session is released')
    assert.deepEqual(await listTurns(f.config, 'session-retention'), [])
  } finally {
    await f.cleanup()
  }
})

test('a fresh session inside keepDays is untouched', async () => {
  const f = await store()
  try {
    await recordTurn(f.config, 1, 'fresh content')
    const report = await sweepRetention(f.config, { keepTurns: 100, keepDays: 30 })
    assert.equal(report.agedTurns, 0)
    assert.equal(report.expiredTurns, 0)
    assert.deepEqual(await listTurns(f.config, 'session-retention'), [1])
  } finally {
    await f.cleanup()
  }
})

test('a copy shared by an expired turn and a surviving one is not deleted', async () => {
  const f = await store()
  try {
    // The same bytes in two Turns: content addressing stores one copy.
    await recordTurn(f.config, 1, 'shared bytes')
    await recordTurn(f.config, 2, 'shared bytes')

    const report = await sweepRetention(f.config, { keepTurns: 1, keepDays: 3650 })
    assert.equal(report.expiredTurns, 1, 'turn 1 expires')
    assert.equal(report.orphanCopies, 0, 'its copy is still referenced by turn 2')
    assert.equal(report.keptDigests, 1)
    // The surviving Turn can still restore, which is the point of keeping it.
    const survivor = await readTurnSnapshot(f.config, 'session-retention', 2)
    assert.equal(survivor?.entries[0]?.side.kind, 'file')
  } finally {
    await f.cleanup()
  }
})

test('a copy no surviving index references is collected', async () => {
  const f = await store()
  try {
    await recordTurn(f.config, 1, 'only copy')
    await recordTurn(f.config, 2, 'newer copy')
    const report = await sweepRetention(f.config, { keepTurns: 1, keepDays: 3650 })
    assert.equal(report.expiredTurns, 1)
    assert.equal(report.orphanCopies, 1, 'the expired turn owned the only reference')
    assert.equal(report.keptDigests, 1)
  } finally {
    await f.cleanup()
  }
})

test('a copy a live capture still holds survives a sweep with no index on disk', async () => {
  const f = await store()
  const sources = await mkdtemp(join(tmpdir(), 'dsh-redo-retention-live-'))
  try {
    const live = join(sources, 'live.txt')
    const stale = join(sources, 'stale.txt')
    await writeFile(live, 'live bytes')
    await writeFile(stale, 'stale bytes')

    // A Turn in flight: captured, index not written yet, because the index only
    // appears when the Turn closes.
    const capture = new TurnCapture(f.config, 'session-live', 1, () => {})
    capture.capture(live)
    await capture.settled()
    // A copy whose Turn was already swept: nothing references this digest.
    const orphan = await capturePath(stale, f.config)
    assert.equal(orphan.ok, true)
    if (!orphan.ok || orphan.side.kind !== 'file') assert.fail('expected a stored copy')
    assert.deepEqual(await listTurns(f.config, 'session-live'), [], 'the live Turn has no index on disk')

    const report = await sweepRetention(
      f.config,
      { keepTurns: 100, keepDays: 3650 },
      Date.now(),
      () => capture.capturedDigests(),
    )
    assert.equal(report.orphanCopies, 1, 'only the unreferenced copy goes')
    assert.equal(report.keptDigests, 1)
    const digests = capture.capturedDigests()
    assert.equal(digests.size, 1)
    const digest = [...digests][0] as string
    assert.equal(await readFile(join(f.config.root, 'objects', digest), 'utf8'), 'live bytes')
    await assert.rejects(readCopy(orphan.side, f.config), { code: 'ENOENT' }, 'an unprotected copy is still collected')
  } finally {
    await f.cleanup()
    await rm(sources, { recursive: true, force: true })
  }
})

test('an aged Session keeps only the evidence of its reclaimed range, then releases it', async () => {
  const f = await store()
  try {
    // The surviving Session is created first and named to sort first: the sweep
    // walks Sessions in readdir order, and the old check only misfired when an
    // emptied Session came after a surviving one, so both name order and
    // creation order have to put it there.
    await recordTurn(f.config, 1, 'kept bytes', 'session-a-keep')
    await recordTurn(f.config, 2, 'kept newer bytes', 'session-a-keep')
    await recordTurn(f.config, 1, 'dropped bytes', 'session-z-drop')

    // Age one Session past `keepDays`. Only the age bound can empty a Session
    // holding a single Turn, so the clock is moved on disk, not in the argument:
    // both Sessions must see the same `now` for the test to mean anything.
    const aged = join(f.config.root, 'index', encodeURIComponent('session-z-drop'), '1.json')
    const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000)
    await utimes(aged, old, old)

    const report = await sweepRetention(f.config, { keepTurns: 100, keepDays: 30 })
    assert.equal(report.agedTurns, 1, 'the idle Session is released')
    assert.equal(report.orphanCopies, 1, 'the released Session\'s copy leaves with it')
    // The boundary survives as evidence: a later rewind of that Session must say
    // "reclaimed", not "this Session never captured anything".
    assert.deepEqual(await listTurns(f.config, 'session-z-drop'), [])
    assert.deepEqual(await readBoundary(f.config, 'session-z-drop'), {
      version: 1,
      sessionId: 'session-z-drop',
      retainedFromTurn: 2,
    })
    const reclaimed = await readSnapshotRange(f.config, 'session-z-drop', 1, 1)
    assert.equal(reclaimed.integrity.kind, 'swept')

    // The untouched Session still has its indexes and every byte they name.
    assert.deepEqual(await listTurns(f.config, 'session-a-keep'), [1, 2])
    for (const turn of [1, 2]) {
      const stored = await readTurnSnapshot(f.config, 'session-a-keep', turn)
      assert.ok(stored !== undefined)
      const side = stored.entries[0]?.side
      assert.equal(side?.kind, 'file')
      if (side?.kind !== 'file') assert.fail(`turn ${turn} lost its copy reference`)
      assert.equal((await readCopy(side, f.config)).toString(), turn === 1 ? 'kept bytes' : 'kept newer bytes')
    }
    assert.equal(report.keptDigests, 2)

    // Once the boundary itself is older than the age bound, the directory is
    // released like any other stale Session.
    const boundary = join(f.config.root, 'index', encodeURIComponent('session-z-drop'), 'boundary.json')
    await utimes(boundary, old, old)
    await sweepRetention(f.config, { keepTurns: 100, keepDays: 30 })
    assert.deepEqual(await listSessions(f.config), ['session-a-keep'], 'the stale evidence directory is gone')
  } finally {
    await f.cleanup()
  }
})

test('one fresh index proves freshness without statting every index in the session', async t => {
  const f = await store()
  let stats: ReturnType<typeof t.mock.method> | undefined
  try {
    await recordTurn(f.config, 1, 'shared bytes')
    const first = await readTurnSnapshot(f.config, 'session-retention', 1)
    assert.ok(first !== undefined)
    // Real indexes, all referring to the real content-addressed copy just
    // captured. This is the default 100-Turn retention scale, not a mock store.
    for (let turn = 2; turn <= 100; turn += 1) {
      await writeFile(join(f.config.root, 'index', 'session-retention', `${turn}.json`), JSON.stringify({ ...first, turn }))
    }
    stats = t.mock.method(fs, 'stat')
    syncBuiltinESMExports()
    const report = await sweepRetention(f.config, { keepTurns: 100, keepDays: 30 })
    const calls = stats.mock.callCount()
    assert.equal(report.expiredTurns, 0)
    assert.equal(report.agedTurns, 0)
    assert.equal(report.keptDigests, 1)
    assert.equal((await listTurns(f.config, 'session-retention')).length, 100)
    const side = first.entries[0]?.side
    assert.ok(side?.kind === 'file')
    assert.equal((await readCopy(side, f.config)).toString(), 'shared bytes')
    t.diagnostic(`100 fresh indexes: stat calls=${calls}`)
    assert.equal(calls, 1, 'one fresh timestamp makes the other age probes redundant')
  } finally {
    stats?.mock.restore()
    syncBuiltinESMExports()
    await f.cleanup()
  }
})

test('the resolved config applies the documented defaults', () => {
  const defaults = {
    keepTurns: 100,
    keepDays: 30,
    maxFileBytes: 2 * 1024 * 1024,
    readOnlyTools: [
      'read', 'read_image', 'glob', 'grep',
      'tool_search', 'deferred_tool_search', 'mcp_tool_search',
    ],
  }
  assert.deepEqual(resolveConfig(undefined), defaults)
  assert.deepEqual(resolveConfig({}), defaults)
})

test('every configured bound is honoured', () => {
  assert.deepEqual(
    resolveConfig({ keepTurns: 7, keepDays: 3, maxFileBytes: 4096, readOnlyTools: [] }),
    { keepTurns: 7, keepDays: 3, maxFileBytes: 4096, readOnlyTools: [] },
  )
  assert.deepEqual(
    resolveConfig({ readOnlyTools: ['glob', 'read', 'glob'] }).readOnlyTools,
    ['glob', 'read'],
    'readOnlyTools is deduplicated in first-seen order',
  )
})

test('an out-of-range or malformed value is a configuration error, not a silent default', () => {
  for (const bad of [
    { keepTurns: 0 }, { keepTurns: -1 }, { keepTurns: 1.5 }, { keepTurns: '10' },
    { keepDays: 0 }, { keepDays: 99999 },
    { maxFileBytes: 0 }, { maxFileBytes: 10 * 1024 * 1024 * 1024 },
    { readOnlyTools: 'glob' },
    { readOnlyTools: [''] },
    { readOnlyTools: ['   '] },
    { readOnlyTools: [42] },
    { readOnlyTools: Array.from({ length: 129 }, (_, index) => `tool_${String(index)}`) },
  ]) {
    assert.throws(() => resolveConfig(bad), TypeError, `expected ${JSON.stringify(bad)} to be rejected`)
  }
})

test('cordis validates through the standard-schema face', () => {
  // This is exactly what `resolveConfig` in cordis's fiber calls.
  const validated = Config['~standard'].validate({ keepTurns: 3 })
  assert.equal('then' in validated, false, 'validation must be synchronous')
  assert.deepEqual(validated.value, {
    keepTurns: 3,
    keepDays: 30,
    maxFileBytes: 2 * 1024 * 1024,
    readOnlyTools: [
      'read', 'read_image', 'glob', 'grep',
      'tool_search', 'deferred_tool_search', 'mcp_tool_search',
    ],
  })
})

// ---------------------------------------------------------------------------
// R5: the close/sweep boundary is protected by construction
// ---------------------------------------------------------------------------

/** Make a real source file in a throwaway directory. */
async function sourceFile(content: string): Promise<{ path: string, cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-redo-ledger-src-'))
  const path = join(directory, 'file.txt')
  await writeFile(path, content)
  return { path, cleanup: async () => { await rm(directory, { recursive: true, force: true }) } }
}

test('a capture being published stays protected until its index is on disk', async () => {
  const f = await store()
  const source = await sourceFile('closing bytes')
  try {
    const ledger = new CaptureLedger(f.config)
    const capture = new TurnCapture(f.config, 'session-closing', 1, () => {})
    ledger.track(capture)
    capture.capture(source.path)
    await capture.settled()
    const digest = [...capture.capturedDigests()][0]
    assert.ok(digest !== undefined)

    // `publish` moves the capture out of the open set before it awaits the index
    // write. A sweep started right now must still keep the copy.
    const closing = ledger.publish(capture, OBSERVED)
    const report = await ledger.sweep({ keepTurns: 100, keepDays: 3650 })
    assert.equal(report.orphanCopies, 0, 'the closing capture is protected')
    const stored = await closing
    assert.ok(stored !== undefined, 'the index was published')
    const side = stored.entries[0]?.side
    assert.equal(side?.kind, 'file')
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    assert.equal((await readCopy(side, f.config)).toString(), 'closing bytes')
  } finally {
    await source.cleanup()
    await f.cleanup()
  }
})

test('a sweep keeps both another open capture and one being published', async () => {
  const f = await store()
  const openSource = await sourceFile('open bytes')
  const closingSource = await sourceFile('closing bytes')
  try {
    const ledger = new CaptureLedger(f.config)
    const openCapture = new TurnCapture(f.config, 'session-open', 1, () => {})
    ledger.track(openCapture)
    openCapture.capture(openSource.path)
    await openCapture.settled()

    const closingCapture = new TurnCapture(f.config, 'session-closing', 1, () => {})
    ledger.track(closingCapture)
    closingCapture.capture(closingSource.path)
    await closingCapture.settled()

    const closing = ledger.publish(closingCapture, OBSERVED)
    const report = await ledger.sweep({ keepTurns: 100, keepDays: 3650 })
    assert.equal(report.orphanCopies, 0)

    const openStored = await ledger.publish(openCapture, OBSERVED)
    await closing
    for (const stored of [openStored]) {
      assert.ok(stored !== undefined)
      const side = stored.entries[0]?.side
      assert.equal(side?.kind, 'file')
      if (side?.kind !== 'file') assert.fail('expected a stored copy')
      assert.equal(await readCopy(side, f.config).then(bytes => bytes.toString()), 'open bytes')
    }
  } finally {
    await openSource.cleanup()
    await closingSource.cleanup()
    await f.cleanup()
  }
})

test('a failed publish stops protecting its copies instead of pinning them forever', async () => {
  const f = await store()
  const source = await sourceFile('unreachable bytes')
  try {
    const ledger = new CaptureLedger(f.config)
    const capture = new TurnCapture(f.config, 'session-failed', 1, () => {})
    ledger.track(capture)
    capture.capture(source.path)
    await capture.settled()
    // A directory at the index path makes publication fail.
    await mkdir(join(f.config.root, 'index', encodeURIComponent('session-failed'), '1.json'), { recursive: true })
    await assert.rejects(ledger.publish(capture, OBSERVED))
    assert.deepEqual([...ledger.liveDigests()], [], 'the failed capture released its protection')
    assert.deepEqual(
      await readdir(join(f.config.root, 'index', encodeURIComponent('session-failed'))),
      ['1.json'],
      'a failed publication cleans up its own temporary file',
    )

    // The broken index is unreadable, and an unreadable index may name copies
    // this sweep cannot enumerate: collecting them would turn a corrupt index
    // into lost history, so the copy phase is refused and reported.
    const blocked = await ledger.sweep({ keepTurns: 100, keepDays: 3650 })
    assert.equal(blocked.unreadableIndexes, 1)
    assert.equal(blocked.orphanCopies, 0, 'nothing is collected while a surviving index cannot be read')

    // Once the store is repaired, the same sweep collects the copy — the
    // refusal defers one pass, it does not leak forever.
    await rm(join(f.config.root, 'index', encodeURIComponent('session-failed')), { recursive: true, force: true })
    const report = await ledger.sweep({ keepTurns: 100, keepDays: 3650 })
    assert.equal(report.orphanCopies, 1, 'the unreachable copy is collected')
  } finally {
    await source.cleanup()
    await f.cleanup()
  }
})
