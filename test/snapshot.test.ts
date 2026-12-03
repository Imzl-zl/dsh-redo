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
 * - a conflict is reported unless the caller allowed overwriting.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { listTurns, readTurnSnapshot, TurnCapture } from '../src/record.ts'
import { restoreSnapshot } from '../src/restore.ts'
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
