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
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveConfig, Config } from '../src/index.ts'
import { listTurns, readTurnSnapshot, sweepRetention, TurnCapture } from '../src/record.ts'
import type { StoreConfig } from '../src/snapshot.ts'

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
  await capture.close()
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

test('the resolved config applies the documented defaults', () => {
  assert.deepEqual(resolveConfig(undefined), { keepTurns: 100, keepDays: 30, maxFileBytes: 2 * 1024 * 1024 })
  assert.deepEqual(resolveConfig({}), { keepTurns: 100, keepDays: 30, maxFileBytes: 2 * 1024 * 1024 })
})

test('every configured bound is honoured', () => {
  assert.deepEqual(
    resolveConfig({ keepTurns: 7, keepDays: 3, maxFileBytes: 4096 }),
    { keepTurns: 7, keepDays: 3, maxFileBytes: 4096 },
  )
})

test('an out-of-range or malformed value is a configuration error, not a silent default', () => {
  for (const bad of [
    { keepTurns: 0 }, { keepTurns: -1 }, { keepTurns: 1.5 }, { keepTurns: '10' },
    { keepDays: 0 }, { keepDays: 99999 },
    { maxFileBytes: 0 }, { maxFileBytes: 10 * 1024 * 1024 * 1024 },
  ]) {
    assert.throws(() => resolveConfig(bad), TypeError, `expected ${JSON.stringify(bad)} to be rejected`)
  }
})

test('cordis validates through the standard-schema face', () => {
  // This is exactly what `resolveConfig` in cordis's fiber calls.
  const validated = Config['~standard'].validate({ keepTurns: 3 })
  assert.equal('then' in validated, false, 'validation must be synchronous')
  assert.deepEqual(validated.value, { keepTurns: 3, keepDays: 30, maxFileBytes: 2 * 1024 * 1024 })
})
