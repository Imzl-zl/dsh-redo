/**
 * Snapshot and restore net.
 *
 * The rules that make a restore safe are the ones worth pinning, because every
 * one of them is invisible when it works and data loss when it does not:
 *
 * - a file the Turn **created** is deleted, not "restored" to empty;
 * - a file **edited** gets its captured bytes back, including binary content;
 * - the **first** capture of a Turn wins, so a second edit in the same Turn does
 *   not overwrite the state the restore needs;
 * - an oversized or irregular side is **masked**, never silently skipped — the
 *   report names it so the UI can say what it left alone;
 * - a symlink is skipped instead of being written through;
 * - a path is only put back when its current content is the proven post-Turn
 *   state (or already the captured pre-state); anything else is a conflict;
 * - retracting an earlier Turn also undoes every later one, so the merge keeps
 *   the **earliest** pre-state of each path (a file a later Turn created is
 *   absent in that Turn's snapshot, and the restore deletes it);
 * - deciding what a restore will do writes nothing, so the UI can ask before the
 *   destructive half runs.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, utimes, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { listTurns, readSnapshotRange, readTurnSnapshot, recordEmptyTurn, TurnCapture } from '../src/record.ts'
import { mergeSnapshots, type AfterSide, type SnapshotEntry, type SnapshotSide } from '../src/index-format.ts'
import { applyRestorePlan, decideRestore, planRestore, restoreSnapshot, type TargetIdentity } from '../src/restore.ts'
import { capturePath, readCopy, sweepObjects, type StoreConfig } from '../src/snapshot.ts'
import { coverage, OBSERVED } from './support/coverage.ts'

/** A throwaway store and workspace for one test. */
async function fixture(options: { maxBytes?: number } = {}): Promise<{
  config: StoreConfig
  workspace: string
  cleanup: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-snap-'))
  const workspace = join(root, 'work')
  await mkdir(workspace, { recursive: true })
  return {
    config: { root: join(root, 'store'), maxBytes: options.maxBytes ?? 1024 * 1024 },
    workspace,
    cleanup: async () => { await rm(root, { recursive: true, force: true }) },
  }
}

/** Build a recorder for one Turn. */
function recorder(config: StoreConfig): TurnCapture {
  return new TurnCapture(config, 'session-1', 3, () => {})
}

/**
 * What a path holds right now, as the host's post-write capture would record it.
 * @param path - absolute path to read.
 * @returns a proven file digest, or absence.
 */
async function afterOf(path: string): Promise<AfterSide> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error: unknown) {
    if ((error as { readonly code?: string }).code === 'ENOENT') return { kind: 'absent' }
    throw error
  }
  return {
    kind: 'file',
    digest: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
    binary: bytes.includes(0),
  }
}

/** Record what each path holds now as the Turn's proven post-state. */
async function recordAfter(capture: TurnCapture, ...paths: readonly string[]): Promise<void> {
  for (const path of paths) capture.recordAfter(path, await afterOf(path))
}

/**
 * Run one Turn the way the host does: capture every path first, then write.
 * @param config - store root.
 * @param sessionId - owning Session.
 * @param turn - Turn number.
 * @param paths - paths the Turn's tools touch.
 * @param writes - the writes the tools then perform.
 */
async function runTurn(
  config: StoreConfig,
  sessionId: string,
  turn: number,
  paths: readonly string[],
  writes: readonly (readonly [string, string])[],
): Promise<void> {
  const capture = new TurnCapture(config, sessionId, turn, () => {})
  for (const path of paths) capture.capture(path)
  await capture.settled()
  for (const [path, content] of writes) await writeFile(path, content)
  await recordAfter(capture, ...writes.map(([path]) => path))
  const stored = await capture.close(OBSERVED)
  assert.ok(stored !== undefined, `turn ${turn} captured nothing`)
}

test('a captured existing file restores its exact bytes', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'a.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    // The capture reads asynchronously; the turn's write must come after it,
    // which the host guarantees by awaiting the intent waterfall.
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.restored, [path])
    assert.equal(await readFile(path, 'utf8'), 'original')
  } finally {
    await f.cleanup()
  }
})

test('a file the turn created is removed by the restore', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'created.txt')
    const capture = recorder(f.config)
    // Captured while absent, which is what the fs intent sees before a create.
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'the turn made this')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.removed, [path])
    await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' })
  } finally {
    await f.cleanup()
  }
})

test('the first capture of a turn wins over later edits in that turn', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'b.txt')
    await writeFile(path, 'v1')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    // A second edit in the same turn must not replace the captured side.
    await writeFile(path, 'v2')
    capture.capture(path)
    await writeFile(path, 'v3')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    assert.equal(stored.entries.length, 1)

    await restoreSnapshot(stored, { config: f.config })
    assert.equal(await readFile(path, 'utf8'), 'v1')
  } finally {
    await f.cleanup()
  }
})

test('binary content round-trips byte for byte', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'image.bin')
    const bytes = Buffer.from([0, 1, 2, 255, 0, 7])
    await writeFile(path, bytes)
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'replaced')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    assert.equal(stored.entries[0]?.side.kind, 'file')

    await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(await readFile(path), bytes)
  } finally {
    await f.cleanup()
  }
})

test('a file past the cap is masked, and the restore reports rather than guesses', async () => {
  const f = await fixture({ maxBytes: 4 })
  try {
    const path = join(f.workspace, 'big.txt')
    await writeFile(path, 'much longer than four bytes')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    assert.deepEqual(stored.entries[0]?.side, { kind: 'masked', reason: 'large' })

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.equal(report.skipped.length, 1)
    assert.equal(report.skipped[0]?.reason, 'masked')
    // The file keeps whatever the turn left, because half a restore is worse.
    assert.equal(await readFile(path, 'utf8'), 'much longer than four bytes')
  } finally {
    await f.cleanup()
  }
})

test('a symlink is skipped instead of written through', { skip: process.platform === 'win32' ? 'creating symlinks needs elevation on Windows' : false }, async () => {
  const f = await fixture()
  try {
    const real = join(f.workspace, 'real.txt')
    const link = join(f.workspace, 'link.txt')
    await writeFile(real, 'real content')
    await symlink(real, link)
    const stored = {
      sessionId: 'session-1',
      turn: 3,
      entries: [{ path: link, side: { kind: 'file' as const, digest: 'x', size: 1, binary: false }, at: 0 }],
    }
    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.skipped.map(entry => entry.reason), ['symlink'])
    // The link's target is untouched: writing through it would edit another file.
    assert.equal(await readFile(real, 'utf8'), 'real content')
  } finally {
    await f.cleanup()
  }
})

test('a file changed after the turn is a conflict and is never overwritten', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'c.txt')
    await writeFile(path, 'before turn')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'during turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    // The user edits it again after the turn.
    await writeFile(path, 'user edit after the turn')

    const refused = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(refused.restored, [])
    assert.deepEqual(refused.skipped.map(entry => entry.reason), ['conflict'])
    assert.equal(await readFile(path, 'utf8'), 'user edit after the turn')
  } finally {
    await f.cleanup()
  }
})

test('restoring twice reports the path as already at the pre-turn content', async () => {
  const f = await fixture()
  try {
    const edited = join(f.workspace, 'edited.txt')
    const created = join(f.workspace, 'created.txt')
    await writeFile(edited, 'before turn')
    const capture = recorder(f.config)
    capture.capture(edited)
    capture.capture(created)
    await capture.settled()
    await writeFile(edited, 'during turn')
    await writeFile(created, 'created by the turn')
    await recordAfter(capture, edited, created)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    const first = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(first.restored, [edited])
    assert.deepEqual(first.removed, [created])
    assert.deepEqual(first.already, [])

    const second = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(second.restored, [], 'a repeated restore writes nothing')
    assert.deepEqual(second.removed, [], 'and deletes nothing')
    assert.deepEqual(second.already, [edited, created])
    assert.deepEqual(second.skipped, [])
    assert.equal(await readFile(edited, 'utf8'), 'before turn')
    await assert.rejects(readFile(created, 'utf8'), { code: 'ENOENT' })
  } finally {
    await f.cleanup()
  }
})

test('before / after / current: only the proven post-turn state may be put back', () => {
  const before: SnapshotSide = { kind: 'file', digest: 'a'.repeat(64), size: 1, binary: false }
  const after: AfterSide = { kind: 'file', digest: 'b'.repeat(64), size: 1, binary: false }
  const other: AfterSide = { kind: 'file', digest: 'c'.repeat(64), size: 1, binary: false }
  const file = (side: { readonly digest: string }): TargetIdentity => ({
    kind: 'file', dev: 1, ino: 2, digest: side.digest,
  })
  const absent: TargetIdentity = { kind: 'absent' }
  const entry = (side: SnapshotSide, afterSide: AfterSide | undefined): SnapshotEntry => ({
    path: 'C:/work/a.txt', side, at: 1, ...afterSide === undefined ? {} : { after: afterSide },
  })

  // A -> B: current B restores A; current A is already restored; anything else is not ours.
  assert.deepEqual(decideRestore(entry(before, after), file(after)), { kind: 'restore' })
  assert.deepEqual(decideRestore(entry(before, after), file(before)), { kind: 'already' })
  assert.equal(decideRestore(entry(before, after), file(other)).kind, 'conflict')
  assert.equal(decideRestore(entry(before, after), absent).kind, 'conflict')

  // absent -> B: current B may be deleted; current absent is already restored.
  assert.deepEqual(decideRestore(entry({ kind: 'absent' }, after), file(after)), { kind: 'restore' })
  assert.deepEqual(decideRestore(entry({ kind: 'absent' }, after), absent), { kind: 'already' })
  assert.equal(decideRestore(entry({ kind: 'absent' }, after), file(other)).kind, 'conflict')

  // A -> absent: current absent may be recreated; current A is already restored.
  assert.deepEqual(decideRestore(entry(before, { kind: 'absent' }), absent), { kind: 'restore' })
  assert.deepEqual(decideRestore(entry(before, { kind: 'absent' }), file(before)), { kind: 'already' })
  assert.equal(decideRestore(entry(before, { kind: 'absent' }), file(other)).kind, 'conflict')

  // No proven after: an old index, an explicit unknown, or a missing observation.
  assert.equal(decideRestore(entry(before, undefined), file(before)).kind, 'unverified')
  assert.equal(decideRestore(entry(before, { kind: 'unknown', reason: 'changed' }), file(after)).kind, 'unverified')
  assert.equal(decideRestore(entry(before, { kind: 'unknown', reason: 'legacy' }), file(before)).kind, 'unverified')
})

test('a legacy index without an after stays readable but never overwrites the workspace', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'legacy.txt')
    await writeFile(path, 'before the turn')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    // No post-write capture: this is what an index written before after-state
    // existed looks like.
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)
    assert.equal(stored.entries[0]?.after, undefined)
    // The user has since changed the file to something the Turn never produced.
    await writeFile(path, 'user content')

    // The captured copy is still readable, so preview/extract keep working.
    const side = stored.entries[0]?.side
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    assert.equal((await readCopy(side, f.config)).toString('utf8'), 'before the turn')

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready, [])
    assert.deepEqual(plan.skipped.map(skip => [skip.path, skip.reason]), [[path, 'unverified']])
    assert.match(plan.skipped[0]?.detail ?? '', /post-turn state cannot be proven/u)

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.equal(await readFile(path, 'utf8'), 'user content', 'an unproven post-state never overwrites current content')
  } finally {
    await f.cleanup()
  }
})

test('a stored copy that went missing is reported, not treated as an empty file', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'd.txt')
    await writeFile(path, 'content')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'during turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    // A retention sweep removed the copy the index still names.
    await sweepObjects(f.config, new Set())
    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.skipped.map(entry => entry.reason), ['missing-copy'])
    assert.equal(await readFile(path, 'utf8'), 'during turn')
  } finally {
    await f.cleanup()
  }
})

test('a turn index survives being written and read back', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'e.txt')
    await writeFile(path, 'stored')
    const capture = recorder(f.config)
    capture.capture(path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    const back = await readTurnSnapshot(f.config, 'session-1', 3)
    assert.deepEqual(back, stored)
    assert.deepEqual(await listTurns(f.config, 'session-1'), [3])
    // A turn that captured nothing has no index, which is not an error.
    assert.equal(await readTurnSnapshot(f.config, 'session-1', 9), undefined)
  } finally {
    await f.cleanup()
  }
})

test('identical content is stored once across paths and turns', async () => {
  const f = await fixture()
  try {
    const first = join(f.workspace, 'one.txt')
    const second = join(f.workspace, 'two.txt')
    await writeFile(first, 'same bytes')
    await writeFile(second, 'same bytes')
    const a = await capturePath(first, f.config)
    const b = await capturePath(second, f.config)
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    if (!a.ok || !b.ok || a.side.kind !== 'file' || b.side.kind !== 'file') assert.fail('expected two file sides')
    assert.equal(a.side.digest, b.side.digest)
  } finally {
    await f.cleanup()
  }
})

test('an irregular path is masked rather than captured as a file', async () => {
  const f = await fixture()
  try {
    const directory = join(f.workspace, 'a-directory')
    await mkdir(directory)
    const outcome = await capturePath(directory, f.config)
    assert.deepEqual(outcome, { ok: false, reason: 'irregular' })
  } finally {
    await f.cleanup()
  }
})

test('capturedDigests exposes the copies this turn holds, and only those', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'digest.txt')
    const created = join(f.workspace, 'never-existed.txt')
    await writeFile(path, 'first bytes')
    const capture = new TurnCapture(f.config, 'session-digests', 7, () => {})
    assert.deepEqual([...capture.capturedDigests()], [], 'a turn that captured nothing holds nothing')

    capture.capture(path)
    await capture.settled()
    // Derived from the bytes rather than from the store, so the digest is not
    // just the implementation restating itself.
    const expected = createHash('sha256').update('first bytes').digest('hex')
    assert.deepEqual([...capture.capturedDigests()], [expected])

    // An `absent` side protects no bytes at all.
    capture.capture(created)
    await capture.settled()
    assert.deepEqual([...capture.capturedDigests()], [expected])

    // A write the Turn performs after the capture does not change what it holds:
    // the point of the set is the pre-Turn copy, which the restore will read.
    await writeFile(path, 'second bytes')
    assert.deepEqual([...capture.capturedDigests()], [expected], 'the captured copy is still the first bytes')
  } finally {
    await f.cleanup()
  }
})

test('restoring from an earlier turn merges every later turn\'s pre-state', async () => {
  const f = await fixture()
  try {
    const one = join(f.workspace, 'one.txt')
    const two = join(f.workspace, 'two.txt')
    const three = join(f.workspace, 'three.txt')
    await writeFile(one, 'one v1')
    // Turn 2 edits a file that already existed.
    await runTurn(f.config, 'session-merge', 2, [one], [[one, 'one v2']])
    await writeFile(two, 'two v1')
    // Turn 4 edits a different existing file, and edits `one` again: its own
    // pre-state for `one` is turn 2's output, which must not win the merge.
    await runTurn(f.config, 'session-merge', 4, [one, two], [[one, 'one v3'], [two, 'two v2']])
    // Turn 5 creates a file, which its own snapshot records as absent.
    await runTurn(f.config, 'session-merge', 5, [three], [[three, 'three v1']])
    // A Turn that wrote no file still records "nothing changed", which is what
    // makes the span from Turn 2 provable instead of "missing".
    await recordEmptyTurn(f.config, 'session-merge', 3, OBSERVED)

    const range = await readSnapshotRange(f.config, 'session-merge', 2, 5)
    assert.deepEqual(range.snapshots.map(stored => stored.turn), [2, 3, 4, 5], 'every Turn of the span has a record')
    assert.deepEqual(range.integrity, { kind: 'complete' }, 'every Turn of the span is accounted for')
    assert.deepEqual(
      (await readSnapshotRange(f.config, 'session-merge', 4, 5)).snapshots.map(stored => stored.turn),
      [4, 5],
    )
    assert.deepEqual(
      (await readSnapshotRange(f.config, 'session-merge', 9, 9)).snapshots,
      [],
      'a turn without an index is not a snapshot',
    )

    const merged = mergeSnapshots(range.snapshots)
    assert.ok(merged !== undefined)
    assert.equal(merged.turn, 2, 'the earliest turn is the state being restored to')
    assert.deepEqual(merged.entries.map(entry => entry.path), [one, two, three], 'first-seen order, one entry per path')
    // The merge is defined on Turn order, not on the order the caller found them.
    assert.deepEqual(mergeSnapshots([...range.snapshots].reverse()), merged)
    assert.equal(mergeSnapshots([]), undefined)
    const report = await restoreSnapshot(merged, { config: f.config })
    assert.deepEqual(report.restored, [one, two], 'every later turn\'s edits are undone')
    assert.deepEqual(report.removed, [three], 'a file a later turn created did not exist before turn 2')
    assert.deepEqual(report.skipped, [])
    assert.equal(await readFile(one, 'utf8'), 'one v1')
    assert.equal(await readFile(two, 'utf8'), 'two v1')
    await assert.rejects(readFile(three, 'utf8'), { code: 'ENOENT' })
  } finally {
    await f.cleanup()
  }
})

test('planRestore names what it cannot restore without touching the workspace', async () => {
  const f = await fixture({ maxBytes: 4 })
  try {
    const big = join(f.workspace, 'big.txt')
    const lost = join(f.workspace, 'lost-copy.txt')
    const fine = join(f.workspace, 'fine.txt')
    const created = join(f.workspace, 'created.txt')
    await writeFile(big, 'much longer than four bytes')
    await writeFile(lost, 'ok')
    await writeFile(fine, 'yes')
    const capture = new TurnCapture(f.config, 'session-plan', 1, () => {})
    for (const path of [big, lost, fine, created]) capture.capture(path)
    await capture.settled()
    // The turn writes: `fine` and `lost` change, `created` appears, `big` stays
    // past the cap (its before is masked, so its after can never make it usable).
    await writeFile(lost, 'the turn changed this')
    await writeFile(fine, 'the turn changed this too')
    await writeFile(created, 'the turn made this')
    await recordAfter(capture, lost, fine, created)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    // Drop only `lost-copy.txt`'s copy: a sweep that missed the digest leaves
    // the index naming bytes that are gone.
    const lostSide = stored.entries.find(entry => entry.path === lost)?.side
    const fineSide = stored.entries.find(entry => entry.path === fine)?.side
    assert.equal(lostSide?.kind, 'file')
    assert.equal(fineSide?.kind, 'file')
    if (fineSide?.kind !== 'file') assert.fail('expected a stored copy for fine.txt')
    await sweepObjects(f.config, new Set([fineSide.digest]))

    const plan = await planRestore(stored, f.config)
    assert.equal(plan.turn, 1)
    assert.deepEqual(
      plan.skipped.map(skip => [skip.path, skip.reason]),
      [[big, 'masked'], [lost, 'missing-copy']],
    )
    assert.deepEqual(plan.ready.map(entry => entry.path), [fine, created])
    // Classifying is read-only: the file the turn created is still there, and
    // every path still holds the bytes the turn left.
    assert.equal(await readFile(created, 'utf8'), 'the turn made this')
    assert.equal(await readFile(big, 'utf8'), 'much longer than four bytes')
    assert.equal(await readFile(lost, 'utf8'), 'the turn changed this')
    assert.equal(await readFile(fine, 'utf8'), 'the turn changed this too')

    // Applying the same classification is the restore, so the two cannot drift.
    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.skipped, plan.skipped)
    assert.deepEqual(report.restored, [fine])
    assert.deepEqual(report.removed, [created])
    assert.equal(await readFile(fine, 'utf8'), 'yes')
  } finally {
    await f.cleanup()
  }
})

test('applyRestorePlan applies the plan it is given instead of classifying again', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'a.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    assert.ok(stored !== undefined)

    // One classification, one apply: this is the shape the host uses when it
    // pre-flights a retraction before asking the loop for a turn, and a second
    // derivation inside the apply would silently override that pre-flight.
    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.skipped, [])
    const digest = createHash('sha256').update('original').digest('hex')
    await rm(join(f.config.root, 'objects', digest), { force: true })

    const report = await applyRestorePlan(plan, { config: f.config })
    // Re-planning would report `missing-copy` and write nothing at all; applying
    // the given plan reaches the read, which reports exactly the same reason —
    // the copy is gone — without re-deciding anything the plan had settled.
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(item => item.reason), ['missing-copy'])
    assert.equal(await readFile(path, 'utf8'), 'changed by the turn')
  } finally {
    await f.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Path identity: the whole directory chain, not just the last component
// ---------------------------------------------------------------------------

/**
 * Store one copy in the fixture store and return its file side.
 * @param config - fixture store.
 * @param workspace - fixture workspace used for the source bytes.
 * @param content - bytes to store.
 */
async function storedSide(
  config: StoreConfig,
  workspace: string,
  content: string,
): Promise<Extract<SnapshotSide, { kind: 'file' }>> {
  const source = join(workspace, `.side-${createHash('sha256').update(content).digest('hex').slice(0, 12)}.txt`)
  await writeFile(source, content)
  const outcome = await capturePath(source, config)
  assert.ok(outcome.ok && outcome.side.kind === 'file')
  return outcome.side
}

/**
 * Create a directory link. Windows needs a junction (no elevation); POSIX a
 * directory symlink. Both make the same nominal child path resolve elsewhere,
 * which is exactly the write-through this module has to refuse.
 * @param target - existing absolute directory.
 * @param linkPath - path to create.
 */
async function directoryLink(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

test('a parent junction is skipped instead of written through', async () => {
  const f = await fixture()
  try {
    const decoy = join(f.workspace, 'decoy')
    await mkdir(decoy)
    const decoyFile = join(decoy, 'code.js')
    await writeFile(decoyFile, 'decoy bytes that must not change')
    const alias = join(f.workspace, 'alias')
    await directoryLink(decoy, alias)
    const side = await storedSide(f.config, f.workspace, 'captured bytes')
    const stored = {
      sessionId: 'session-1',
      turn: 3,
      entries: [{ path: join(alias, 'code.js'), side, at: 0 }],
    }

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready, [], 'the path must not be planned as writable')
    assert.deepEqual(plan.skipped.map(skip => skip.reason), ['symlink'])

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.equal(await readFile(decoyFile, 'utf8'), 'decoy bytes that must not change', 'the junction target was never touched')
  } finally {
    await f.cleanup()
  }
})

test('a multi-level chain with a junction anywhere in it is skipped', async () => {
  const f = await fixture()
  try {
    const decoy = join(f.workspace, 'decoy')
    await mkdir(join(decoy, 'inner'), { recursive: true })
    const decoyFile = join(decoy, 'inner', 'code.js')
    await writeFile(decoyFile, 'lower decoy bytes')
    const alias = join(f.workspace, 'alias')
    await directoryLink(decoy, alias)
    const side = await storedSide(f.config, f.workspace, 'captured bytes')
    const stored = {
      sessionId: 'session-1',
      turn: 3,
      entries: [{ path: join(alias, 'inner', 'code.js'), side, at: 0 }],
    }

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready, [])
    assert.deepEqual(plan.skipped.map(skip => skip.reason), ['symlink'])
    await restoreSnapshot(stored, { config: f.config })
    assert.equal(await readFile(decoyFile, 'utf8'), 'lower decoy bytes')
  } finally {
    await f.cleanup()
  }
})

test('a directory replaced after the plan is not written through', async () => {
  const f = await fixture()
  try {
    const work = join(f.workspace, 'work')
    await mkdir(work)
    const file = join(work, 'code.js')
    await writeFile(file, 'before the turn')
    const side = await storedSide(f.config, f.workspace, 'captured bytes')
    const stored = {
      sessionId: 'session-1',
      turn: 3,
      entries: [{ path: file, side, at: 0, after: await afterOf(file) }],
    }
    const plan = await planRestore(stored, f.config)
    assert.equal(plan.ready.length, 1, 'the untouched path is planned')

    // Between the plan and the apply, the directory becomes a junction into an
    // unrelated place. The apply must re-check what it planned against.
    await rename(work, join(f.workspace, 'work-real'))
    const decoy = join(f.workspace, 'decoy')
    await mkdir(decoy)
    const decoyFile = join(decoy, 'code.js')
    await writeFile(decoyFile, 'decoy bytes that must not change')
    await directoryLink(decoy, work)

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['symlink'])
    assert.equal(await readFile(decoyFile, 'utf8'), 'decoy bytes that must not change')
    assert.equal(await readFile(join(f.workspace, 'work-real', 'code.js'), 'utf8'), 'before the turn')
  } finally {
    await f.cleanup()
  }
})

test('a target replaced by a junction after the plan is skipped', async () => {
  const f = await fixture()
  try {
    const file = join(f.workspace, 'code.js')
    await writeFile(file, 'before the turn')
    const side = await storedSide(f.config, f.workspace, 'captured bytes')
    const plan = await planRestore({
      sessionId: 'session-1', turn: 3, entries: [{ path: file, side, at: 0, after: await afterOf(file) }],
    }, f.config)
    assert.equal(plan.ready.length, 1)

    await rm(file, { force: true })
    const decoy = join(f.workspace, 'decoy-target')
    await mkdir(decoy)
    await directoryLink(decoy, file)

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['symlink'])
  } finally {
    await f.cleanup()
  }
})

test('a directory that appears after the plan is not adopted', async () => {
  const f = await fixture()
  try {
    const missing = join(f.workspace, 'newdir')
    const file = join(missing, 'code.js')
    const side = await storedSide(f.config, f.workspace, 'captured bytes')
    // The turn deleted the file: the captured pre-state is the stored copy and
    // the proven post-state is absence.
    const stored = {
      sessionId: 'session-1', turn: 3,
      entries: [{ path: file, side, at: 0, after: { kind: 'absent' as const } }],
    }
    // The plan records that `newdir` did not exist; a restore may create it.
    const plan = await planRestore(stored, f.config)
    assert.equal(plan.ready.length, 1)
    assert.equal(plan.ready[0]?.identity.missingFrom, missing)

    // Something else creates the directory first: its identity is unproven.
    await mkdir(missing)
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['conflict'])
    assert.match(report.skipped[0]?.detail ?? '', /appeared after the plan/)
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
  } finally {
    await f.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Empty-Turn records: proof, not silence
// ---------------------------------------------------------------------------

test('an empty Turn that ran no tool proves it changed nothing', async () => {
  const f = await fixture()
  try {
    await recordEmptyTurn(f.config, 'session-empty', 1, OBSERVED)
    const range = await readSnapshotRange(f.config, 'session-empty', 1, 1)
    assert.deepEqual(range.integrity, { kind: 'complete' })
    assert.deepEqual(range.snapshots.map(stored => stored.entries), [[]])
  } finally {
    await f.cleanup()
  }
})

test('an empty Turn that ran an uncaptured tool is unknown, not "unchanged"', async () => {
  const f = await fixture()
  try {
    await recordEmptyTurn(f.config, 'session-shell', 1, coverage({ opaqueTools: ['pwsh'] }))
    const range = await readSnapshotRange(f.config, 'session-shell', 1, 1)
    assert.equal(range.integrity.kind, 'unknown')
    assert.match(range.integrity.kind === 'unknown' ? range.integrity.detail : '', /terminal commands/)
  } finally {
    await f.cleanup()
  }
})

test('a span with a missing index is unknown, and a corrupt one is corrupt', async () => {
  const f = await fixture()
  try {
    await recordEmptyTurn(f.config, 'session-gap', 1, OBSERVED)
    // Turn 2 never happened as far as the store knows: the span cannot be
    // proven, so a strict caller must refuse rather than skip it.
    await recordEmptyTurn(f.config, 'session-gap', 3, OBSERVED)
    const gap = await readSnapshotRange(f.config, 'session-gap', 1, 3)
    assert.equal(gap.integrity.kind, 'unknown')
    assert.match(gap.integrity.kind === 'unknown' ? gap.integrity.detail : '', /turn 2 has no index/)
    assert.deepEqual(gap.snapshots.map(stored => stored.turn), [1, 3])

    await writeFile(join(f.config.root, 'index', encodeURIComponent('session-gap'), '3.json'), '{not json')
    // A Turn that did record "nothing changed" restores completeness; the
    // unreadable index is then the remaining problem and is named as corruption.
    await recordEmptyTurn(f.config, 'session-gap', 2, OBSERVED)
    const corrupt = await readSnapshotRange(f.config, 'session-gap', 1, 3)
    assert.equal(corrupt.integrity.kind, 'corrupt')
    assert.deepEqual(corrupt.snapshots.map(stored => stored.turn), [1, 2])
  } finally {
    await f.cleanup()
  }
})

// ---------------------------------------------------------------------------
// R4: a copy is what its address says, or it is not restorable
// ---------------------------------------------------------------------------

/**
 * Replace one stored copy's bytes without touching its name.
 * @param config - fixture store.
 * @param digest - the copy to corrupt.
 * @param bytes - what to leave at the object path.
 */
async function corruptCopy(config: StoreConfig, digest: string, bytes: string): Promise<void> {
  await writeFile(join(config.root, 'objects', digest), bytes)
}

test('a copy whose bytes no longer hash to its digest is reported, never written back', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'tampered.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    const side = stored.entries[0]?.side
    assert.equal(side?.kind, 'file')
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    // Same length, different bytes: only the hash can tell, which is exactly the
    // check that used to be missing.
    await corruptCopy(f.config, side.digest, 'tampered')

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready, [], 'the plan may not promise bytes it cannot verify')
    assert.deepEqual(plan.skipped.map(skip => [skip.path, skip.reason]), [[path, 'bad-copy']])
    assert.match(plan.skipped[0]?.detail ?? '', /hashes to/u)

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.equal(await readFile(path, 'utf8'), 'changed by the turn', 'the workspace was not rewritten with foreign bytes')
  } finally {
    await f.cleanup()
  }
})

test('a copy whose size disagrees with the index is reported before the hash is trusted', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'resized.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)
    const side = stored.entries[0]?.side
    if (side?.kind !== 'file') assert.fail('expected a stored copy')
    await corruptCopy(f.config, side.digest, 'much longer than the index says')

    const report = await restoreSnapshot(stored, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['bad-copy'])
    assert.match(report.skipped[0]?.detail ?? '', /but the index says/u)
    assert.equal(await readFile(path, 'utf8'), 'changed by the turn')
  } finally {
    await f.cleanup()
  }
})

test('an index naming something that is not an address restores nothing', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'outside.txt')
    await writeFile(path, 'current bytes')
    // A hand-built record is exactly what a corrupted or hostile index can
    // become: the reader must refuse the address, not join it onto the store.
    const stored = {
      sessionId: 'session-forged',
      turn: 1,
      entries: [{
        path,
        side: { kind: 'file' as const, digest: '../../escape', size: 4, binary: false },
        at: 1,
        after: await afterOf(path),
      }],
      coverage: OBSERVED,
    }
    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready, [])
    assert.deepEqual(plan.skipped.map(skip => skip.reason), ['bad-copy'])
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.equal(await readFile(path, 'utf8'), 'current bytes')
  } finally {
    await f.cleanup()
  }
})

test('a restore cannot delete a new file or recreate a file removed after planning', async () => {
  const f = await fixture()
  try {
    const appeared = join(f.workspace, 'appeared.txt')
    const vanished = join(f.workspace, 'vanished.txt')
    const side = await storedSide(f.config, f.workspace, 'original')
    await writeFile(vanished, 'changed by the turn')
    const plan = await planRestore({
      sessionId: 'session-1', turn: 3,
      entries: [
        { path: appeared, side: { kind: 'absent' }, at: 0, after: await afterOf(appeared) },
        { path: vanished, side, at: 0, after: await afterOf(vanished) },
      ],
    }, f.config)
    assert.deepEqual(plan.skipped, [])

    await writeFile(appeared, 'user-created')
    await rm(vanished)
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [[appeared, 'conflict'], [vanished, 'conflict']])
    assert.equal(await readFile(appeared, 'utf8'), 'user-created')
    await assert.rejects(readFile(vanished), { code: 'ENOENT' })
  } finally {
    await f.cleanup()
  }
})

test('in-place edits after planning prevent both overwrite and removal, even with the same size and mtime', async () => {
  const f = await fixture()
  try {
    const edited = join(f.workspace, 'edited.txt')
    const created = join(f.workspace, 'created.txt')
    const side = await storedSide(f.config, f.workspace, 'original')
    const timestamp = new Date('2020-01-01T00:00:00Z')
    for (const path of [edited, created]) {
      await writeFile(path, 'tool')
      await utimes(path, timestamp, timestamp)
    }
    const plan = await planRestore({
      sessionId: 'session-1', turn: 3,
      entries: [
        { path: edited, side, at: 0, after: await afterOf(edited) },
        { path: created, side: { kind: 'absent' }, at: 0, after: await afterOf(created) },
      ],
    }, f.config)
    assert.deepEqual(plan.skipped, [])

    for (const path of [edited, created]) {
      const before = await stat(path)
      await writeFile(path, 'user')
      await utimes(path, timestamp, timestamp)
      const after = await stat(path)
      assert.deepEqual([after.ino, after.size, after.mtimeMs], [before.ino, before.size, before.mtimeMs])
    }
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [[edited, 'conflict'], [created, 'conflict']])
    assert.equal(await readFile(edited, 'utf8'), 'user')
    assert.equal(await readFile(created, 'utf8'), 'user')
  } finally {
    await f.cleanup()
  }
})

test('a same-named file replaced after the plan is not overwritten', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'replaced.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.skipped, [])
    // A different file now occupies the same name. Replacing via rename while
    // the original still exists guarantees a distinct inode on POSIX as well as
    // Windows (an unlink followed immediately by create can reuse the freed ino
    // on ext4/tmpfs).
    const replacement = join(f.workspace, 'replaced.new.txt')
    await writeFile(replacement, 'impostor wrote this')
    await rename(replacement, path)

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [], 'the plan named a file that no longer exists')
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [[path, 'conflict']])
    assert.match(report.skipped[0]?.detail ?? '', /replaced by a different file/u)
    assert.equal(await readFile(path, 'utf8'), 'impostor wrote this', 'the other file keeps its bytes')
  } finally {
    await f.cleanup()
  }
})

test('moving the open target during verification leaves the renamed file untouched', async t => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'target.txt')
    const moved = join(f.workspace, 'moved.txt')
    const side = await storedSide(f.config, f.workspace, 'original')
    await writeFile(path, 'turn')
    const plan = await planRestore({
      sessionId: 'session-1', turn: 3, entries: [{ path, side, at: 0, after: await afterOf(path) }],
    }, f.config)
    const sample = await open(path, 'r')
    const prototype = Object.getPrototypeOf(sample)
    const target = await sample.stat()
    await sample.close()
    const read = prototype.read
    const statHandle = prototype.stat
    const readHandles = new WeakSet<FileHandle>()
    t.mock.method(prototype, 'read', async function (this: FileHandle, ...args: unknown[]) {
      readHandles.add(this)
      return await read.apply(this, args)
    })
    t.mock.method(prototype, 'stat', async function (this: FileHandle) {
      const result = await statHandle.call(this)
      if (result.ino === target.ino && readHandles.delete(this)) await rename(path, moved)
      return result
    })
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [[path, 'conflict']])
    assert.equal(await readFile(moved, 'utf8'), 'turn')
  } finally {
    t.mock.restoreAll()
    await f.cleanup()
  }
})

test('identity, not content, decides: an identical file at the same name is still a conflict', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'same-bytes.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)

    const plan = await planRestore(stored, f.config)
    // Same bytes as the captured copy, replaced atomically via rename so the
    // new file gets a distinct inode: a comparison of content alone cannot tell
    // this is a different file, which is exactly why the plan records dev+ino.
    const replacement = join(f.workspace, 'same-bytes.new.txt')
    await writeFile(replacement, 'original')
    await rename(replacement, path)

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['conflict'])
    assert.equal(await readFile(path, 'utf8'), 'original')
  } finally {
    await f.cleanup()
  }
})

test('a path the plan recorded as absent is created exclusively', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'recreated.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    // The Turn deleted the file, so the plan records "absent" and the restore's
    // job is to bring the captured bytes back.
    await rm(path, { force: true })
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)

    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.ready.map(entry => entry.path), [path])
    // Somebody else re-created the path first.
    await writeFile(path, 'the other file')

    const report = await applyRestorePlan(plan, { config: f.config })
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['conflict'])
    assert.match(report.skipped[0]?.detail ?? '', /appeared after the plan/u)
    assert.equal(await readFile(path, 'utf8'), 'the other file', 'an exclusive create never overwrites')
  } finally {
    await f.cleanup()
  }
})

test('restoring an existing and a deleted file completes short writes and reports sync failure', async t => {
  const f = await fixture()
  try {
    const edited = join(f.workspace, 'edited.txt')
    const deleted = join(f.workspace, 'deleted.txt')
    const side = await storedSide(f.config, f.workspace, 'original')
    await writeFile(edited, 'longer content left by the turn')
    const plan = await planRestore({
      sessionId: 'session-1', turn: 3,
      entries: [
        { path: edited, side, at: 0, after: await afterOf(edited) },
        { path: deleted, side, at: 0, after: { kind: 'absent' as const } },
      ],
    }, f.config)
    assert.deepEqual(plan.skipped, [])

    const sample = await open(edited, 'r')
    const prototype = Object.getPrototypeOf(sample)
    await sample.close()
    const write = prototype.write
    t.mock.method(prototype, 'write', function (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) {
      return write.call(this, buffer, offset, Math.min(length, 2), position)
    })
    t.mock.method(prototype, 'sync', async () => { throw new Error('sync failed') }, { times: 1 })
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.equal(await readFile(edited, 'utf8'), 'original')
    assert.equal(await readFile(deleted, 'utf8'), 'original')
    assert.deepEqual(report.skipped.map(skip => [skip.path, skip.reason]), [[edited, 'failed']])
    assert.deepEqual(report.restored, [deleted])
  } finally {
    t.mock.restoreAll()
    await f.cleanup()
  }
})

test('a hard link cannot redirect a rewrite into a second file name before or after planning', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'edited.txt')
    const other = join(f.workspace, 'other.txt')
    const side = await storedSide(f.config, f.workspace, 'original')
    await writeFile(path, 'current')
    const snapshot = {
      sessionId: 'session-1', turn: 1, entries: [{ path, side, at: 0, after: await afterOf(path) }],
    }
    const plan = await planRestore(snapshot, f.config)
    await link(path, other)
    const report = await applyRestorePlan(plan, { config: f.config })
    assert.equal(await readFile(other, 'utf8'), 'current')
    assert.deepEqual(report.skipped.map(skip => skip.reason), ['conflict'])
    const replanned = await planRestore(snapshot, f.config)
    assert.deepEqual(replanned.skipped.map(skip => skip.reason), ['conflict'])
  } finally {
    await f.cleanup()
  }
})

test('cancelling while reading the current file stops a pending deletion', async t => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'new.txt')
    await writeFile(path, 'created by the turn')
    const plan = await planRestore({
      sessionId: 'session-1', turn: 1,
      entries: [{ path, side: { kind: 'absent' }, at: 0, after: await afterOf(path) }],
    }, f.config)
    const sample = await open(path, 'r')
    const prototype = Object.getPrototypeOf(sample)
    await sample.close()
    const controller = new AbortController()
    const read = prototype.read
    t.mock.method(prototype, 'read', function (this: FileHandle, ...params: unknown[]) {
      controller.abort()
      return read.apply(this, params)
    }, { times: 1 })
    const report = await applyRestorePlan(plan, { config: f.config, signal: controller.signal })
    assert.equal(report.stopped, 'cancelled')
    assert.deepEqual(report.removed, [])
    assert.equal(await readFile(path, 'utf8'), 'created by the turn')
  } finally {
    t.mock.restoreAll()
    await f.cleanup()
  }
})

test('a cancelled pass returns the report it reached instead of throwing', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'cancelled.txt')
    await writeFile(path, 'original')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'changed by the turn')
    await recordAfter(capture, path)
    const stored = await capture.close(OBSERVED)

    const plan = await planRestore(stored, f.config)
    // Already cancelled: nothing is written, and the caller still learns what the
    // plan would have done. A throw here would take the counts with it, which is
    // the one thing a half-finished restore must not lose.
    const report = await applyRestorePlan(plan, {
      config: f.config,
      signal: AbortSignal.abort(),
    })
    assert.equal(report.stopped, 'cancelled')
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.removed, [])
    assert.equal(await readFile(path, 'utf8'), 'changed by the turn')
    assert.deepEqual(report.skipped, plan.skipped, 'what the plan already refused is still reported')
  } finally {
    await f.cleanup()
  }
})
