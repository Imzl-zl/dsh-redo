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
 * - a conflict is reported unless the caller allowed overwriting;
 * - retracting an earlier Turn also undoes every later one, so the merge keeps
 *   the **earliest** pre-state of each path (a file a later Turn created is
 *   absent in that Turn's snapshot, and the restore deletes it);
 * - deciding what a restore will do writes nothing, so the UI can ask before the
 *   destructive half runs.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { listTurns, readSnapshotRange, readTurnSnapshot, TurnCapture } from '../src/record.ts'
import { mergeSnapshots, applyRestorePlan, planRestore, restoreSnapshot } from '../src/restore.ts'
import { capturePath, sweepObjects, type StoreConfig } from '../src/snapshot.ts'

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
  const stored = await capture.close()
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)

    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)

    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)
    assert.equal(stored.entries.length, 1)

    await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)
    assert.equal(stored.entries[0]?.side.kind, 'file')

    await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)
    assert.deepEqual(stored.entries[0]?.side, { kind: 'masked', reason: 'large' })

    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
    assert.deepEqual(report.skipped.map(entry => entry.reason), ['symlink'])
    // The link's target is untouched: writing through it would edit another file.
    assert.equal(await readFile(real, 'utf8'), 'real content')
  } finally {
    await f.cleanup()
  }
})

test('a file changed after the turn is a conflict unless overwriting is allowed', async () => {
  const f = await fixture()
  try {
    const path = join(f.workspace, 'c.txt')
    await writeFile(path, 'before turn')
    const capture = recorder(f.config)
    capture.capture(path)
    await capture.settled()
    await writeFile(path, 'during turn')
    const stored = await capture.close()
    assert.ok(stored !== undefined)
    // The user edits it again after the turn.
    await writeFile(path, 'user edit after the turn')

    const refused = await restoreSnapshot(stored, { config: f.config, overwrite: false })
    assert.deepEqual(refused.skipped.map(entry => entry.reason), ['conflict'])
    assert.equal(await readFile(path, 'utf8'), 'user edit after the turn')

    const forced = await restoreSnapshot(stored, { config: f.config, overwrite: true })
    assert.deepEqual(forced.restored, [path])
    assert.equal(await readFile(path, 'utf8'), 'before turn')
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)

    // A retention sweep removed the copy the index still names.
    await sweepObjects(f.config, new Set())
    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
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
    const stored = await capture.close()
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

    const range = await readSnapshotRange(f.config, 'session-merge', 2)
    assert.deepEqual(range.map(stored => stored.turn), [2, 4, 5], 'ascending, only turns with an index')
    assert.deepEqual((await readSnapshotRange(f.config, 'session-merge', 4)).map(stored => stored.turn), [4, 5])
    assert.deepEqual(await readSnapshotRange(f.config, 'session-merge', 9), [], 'a turn without an index is not a snapshot')

    const merged = mergeSnapshots(range)
    assert.ok(merged !== undefined)
    assert.equal(merged.turn, 2, 'the earliest turn is the state being restored to')
    assert.deepEqual(merged.entries.map(entry => entry.path), [one, two, three], 'first-seen order, one entry per path')
    // The merge is defined on Turn order, not on the order the caller found them.
    assert.deepEqual(mergeSnapshots([...range].reverse()), merged)
    assert.equal(mergeSnapshots([]), undefined)

    const report = await restoreSnapshot(merged, { config: f.config, overwrite: true })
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
    await writeFile(created, 'the turn made this')
    const stored = await capture.close()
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
    assert.equal(await readFile(lost, 'utf8'), 'ok')
    assert.equal(await readFile(fine, 'utf8'), 'yes')

    // Applying the same classification is the restore, so the two cannot drift.
    const report = await restoreSnapshot(stored, { config: f.config, overwrite: true })
    assert.deepEqual(report.skipped, plan.skipped)
    assert.deepEqual(report.restored, [fine])
    assert.deepEqual(report.removed, [created])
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
    const stored = await capture.close()
    assert.ok(stored !== undefined)

    // One classification, one apply: this is the shape the host uses when it
    // pre-flights a retraction before asking the loop for a turn, and a second
    // derivation inside the apply would silently override that pre-flight.
    const plan = await planRestore(stored, f.config)
    assert.deepEqual(plan.skipped, [])
    const digest = createHash('sha256').update('original').digest('hex')
    await rm(join(f.config.root, 'objects', digest), { force: true })

    const report = await applyRestorePlan(plan, { config: f.config, overwrite: true })
    // Re-planning would report `missing-copy` and write nothing at all; applying
    // the given plan reaches the read and reports the failure, which is the
    // honest difference between "decided" and "done".
    assert.deepEqual(report.restored, [])
    assert.deepEqual(report.skipped.map(item => item.reason), ['failed'])
    assert.equal(await readFile(path, 'utf8'), 'changed by the turn')
  } finally {
    await f.cleanup()
  }
})
