/**
 * The index format's own net.
 *
 * An index is data this plugin did not just create: it is read back after a
 * restart, by a command that is about to write files. Every rule here is one an
 * attacker — or a half-written file — would otherwise get to choose:
 *
 * - a digest that is not a SHA-256 address would address a path outside
 *   `objects/`;
 * - a path that is not absolute would make a restore depend on the cwd;
 * - a duplicate path would make the restore's choice depend on array order;
 * - a size past the cap would size an allocation from data on disk;
 * - a half-written coverage record would be read as "this Turn was watched".
 *
 * The completeness rule is pinned here too, because it is the one place both
 * halves agree what a span proves.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import {
  boundaryRelativePath, combineRange, indexRelativePath, isDigest, MAX_COPY_BYTES, objectRelativePath,
  parseBoundary, parseCoverage, parseSide, parseStoredSnapshot, sessionDirectoryName, turnIssue,
  type StoredSnapshot, type TurnCoverage, type TurnRead,
} from '../src/index-format.ts'

/** A digest of the given content, as the store writes it. */
function digestOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** A well-formed record: one captured file, watched, no opaque tool. */
function record(overrides: Partial<StoredSnapshot> = {}): StoredSnapshot {
  return {
    sessionId: 'session-1',
    turn: 3,
    entries: [{
      path: '/work/a.txt',
      side: { kind: 'file', digest: digestOf('hello'), size: 5, binary: false },
      at: 1_700_000_000_000,
    }],
    coverage: { observedFromStart: true, opaqueTools: [], selfRestored: false, lateWrites: false },
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Addresses and paths
// ---------------------------------------------------------------------------

test('only a 64-character lowercase SHA-256 address is a digest', () => {
  assert.equal(isDigest(digestOf('x')), true)
  assert.equal(isDigest(digestOf('x').toUpperCase()), false, 'an uppercase address is not the name this store writes')
  assert.equal(isDigest(''), false)
  assert.equal(isDigest('0'.repeat(63)), false)
  assert.equal(isDigest('0'.repeat(65)), false)
  assert.equal(isDigest('../../etc/passwd'), false, 'a traversal is not an address')
  assert.equal(isDigest(`${'a'.repeat(63)}g`), false)
})

test('the store layout is built in one place, with a separator both halves can use', () => {
  const digest = digestOf('x')
  assert.equal(objectRelativePath(digest), `objects/${digest}`)
  assert.equal(indexRelativePath('session/with slash', 4), `index/${encodeURIComponent('session/with slash')}/4.json`)
  assert.equal(boundaryRelativePath('s'), `index/s/boundary.json`)
  assert.equal(sessionDirectoryName('a b'), 'a%20b')
  // The encoded name contains no separator, so a Session id cannot escape its
  // own directory.
  assert.equal(sessionDirectoryName('../x').includes('/'), false)
})

// ---------------------------------------------------------------------------
// Parsing: exactly this format, or nothing
// ---------------------------------------------------------------------------

test('a side is parsed exactly, and every off-format field is rejected', () => {
  assert.deepEqual(parseSide({ kind: 'absent' }), { kind: 'absent' })
  assert.deepEqual(parseSide({ kind: 'masked', reason: 'large' }), { kind: 'masked', reason: 'large' })
  assert.equal(parseSide({ kind: 'masked', reason: 'weird' }), undefined)

  const good = { kind: 'file', digest: digestOf('a'), size: 1, binary: false }
  assert.deepEqual(parseSide(good), good)
  assert.equal(parseSide({ ...good, digest: 'not-a-digest' }), undefined)
  assert.equal(parseSide({ ...good, size: -1 }), undefined)
  assert.equal(parseSide({ ...good, size: 1.5 }), undefined)
  assert.equal(parseSide({ ...good, size: MAX_COPY_BYTES + 1 }), undefined)
  assert.equal(parseSide({ ...good, binary: 'no' }), undefined)
  assert.equal(parseSide({ kind: 'other' }), undefined)
})

test('a record must match its own coordinates and carry only real paths', () => {
  const good = record()
  assert.deepEqual(parseStoredSnapshot(good, 'session-1', 3), good)
  assert.equal(parseStoredSnapshot(good, 'session-1', 4), undefined, 'a record cannot be read as another Turn')
  assert.equal(parseStoredSnapshot(good, 'session-2', 3), undefined, 'a record cannot be read as another Session')

  const relative = record({ entries: [{ ...good.entries[0]!, path: 'relative/a.txt' }] })
  assert.equal(parseStoredSnapshot(relative, 'session-1', 3), undefined, 'a relative path would depend on the cwd')

  const duplicate = record({ entries: [good.entries[0]!, good.entries[0]!] })
  assert.equal(parseStoredSnapshot(duplicate, 'session-1', 3), undefined, 'one side per path')

  const badTime = record({ entries: [{ ...good.entries[0]!, at: Number.NaN }] })
  assert.equal(parseStoredSnapshot(badTime, 'session-1', 3), undefined)

  // A Windows-style and a POSIX absolute path are both what a host writes.
  for (const path of ['C:\\work\\a.txt', '/work/a.txt']) {
    const stored = record({ entries: [{ ...good.entries[0]!, path }] })
    assert.deepEqual(parseStoredSnapshot(stored, 'session-1', 3)?.entries.map(entry => entry.path), [path])
  }
})

test('coverage is all-or-nothing, because a half record reads as a claim', () => {
  const complete: TurnCoverage = { observedFromStart: true, opaqueTools: ['pwsh'], selfRestored: false, lateWrites: false }
  assert.deepEqual(parseCoverage(complete), complete)
  assert.equal(parseCoverage({ observedFromStart: true }), undefined)
  assert.equal(parseCoverage({ ...complete, opaqueTools: [1] }), undefined)
  assert.deepEqual(parseCoverage({ ...complete, opaqueTools: ['pwsh', 'pwsh'] }), complete, 'duplicates collapse to the first')
  assert.equal(parseCoverage({ ...complete, observedFromStart: 'yes' }), undefined)
  assert.equal(parseStoredSnapshot(record({ coverage: { observedFromStart: true } as never }), 'session-1', 3), undefined)
})

test('a boundary is versioned and must describe its own Session', () => {
  assert.deepEqual(parseBoundary({ version: 1, sessionId: 's', retainedFromTurn: 4 }, 's'), {
    version: 1, sessionId: 's', retainedFromTurn: 4,
  })
  assert.equal(parseBoundary({ version: 2, sessionId: 's', retainedFromTurn: 4 }, 's'), undefined)
  assert.equal(parseBoundary({ version: 1, sessionId: 't', retainedFromTurn: 4 }, 's'), undefined)
  assert.equal(parseBoundary({ version: 1, sessionId: 's', retainedFromTurn: 0 }, 's'), undefined)
})

// ---------------------------------------------------------------------------
// Completeness
// ---------------------------------------------------------------------------

test('a watched Turn whose tools could only write through the store is complete', () => {
  assert.equal(turnIssue(record()), undefined)
  // An empty capture list is not a doubt by itself: the coverage says why.
  assert.equal(turnIssue(record({ entries: [] })), undefined)
})

test('an opaque tool makes the Turn incomplete, and names itself', () => {
  const stored = record({
    coverage: { observedFromStart: true, opaqueTools: ['pwsh', 'grep'], selfRestored: false, lateWrites: false },
  })
  const issue = turnIssue(stored)
  assert.match(issue ?? '', /turn 3 ran pwsh, grep/u)
  assert.match(issue ?? '', /cannot be restored/u)
})

test('an unobserved Turn, the plugin\'s own restore, and a late write are each incomplete', () => {
  assert.match(turnIssue(record({
    coverage: { observedFromStart: false, opaqueTools: [], selfRestored: false, lateWrites: false },
  })) ?? '', /not observed from its start/u)
  assert.match(turnIssue(record({
    coverage: { observedFromStart: true, opaqueTools: [], selfRestored: true, lateWrites: false },
  })) ?? '', /restored by this plugin/u)
  assert.match(turnIssue(record({
    coverage: { observedFromStart: true, opaqueTools: [], selfRestored: false, lateWrites: true },
  })) ?? '', /after it closed/u)
})

test('a record written before coverage existed cannot be guessed complete', () => {
  // The one legacy fact that is still proof: a watched Turn with an empty record
  // and no tool run.
  assert.equal(turnIssue({ sessionId: 's', turn: 1, entries: [], tools: false }), undefined)
  for (const tools of [true, 'unknown', undefined] as const) {
    assert.match(
      turnIssue({ sessionId: 's', turn: 1, entries: [], tools }) ?? '',
      /before this plugin tracked/u,
    )
  }
  // Entries do not turn an old record into a proof either: the old field said a
  // tool ran, not whether that tool could hide a write.
  assert.match(turnIssue({
    sessionId: 's',
    turn: 1,
    entries: [{ path: '/w/a', side: { kind: 'absent' }, at: 1 }],
    tools: true,
  }) ?? '', /before this plugin tracked/u)
})

// ---------------------------------------------------------------------------
// Range reduction
// ---------------------------------------------------------------------------

test('a complete span returns its snapshots ascending', () => {
  const reads: TurnRead[] = [
    { turn: 1, state: 'ok', stored: record({ turn: 1 }) },
    { turn: 2, state: 'ok', stored: record({ turn: 2, entries: [] }) },
  ]
  const range = combineRange(1, 2, reads, { kind: 'absent' })
  assert.deepEqual(range.integrity, { kind: 'complete' })
  assert.deepEqual(range.snapshots.map(stored => stored.turn), [1, 2])
})

test('a range collects unobserved tool names once in Turn order', () => {
  const reads: TurnRead[] = [
    {
      turn: 1,
      state: 'ok',
      stored: record({
        turn: 1,
        coverage: { observedFromStart: true, opaqueTools: ['pwsh', 'mcp__netcatty__exec'], selfRestored: false, lateWrites: false },
      }),
    },
    {
      turn: 2,
      state: 'ok',
      stored: record({
        turn: 2,
        coverage: { observedFromStart: true, opaqueTools: ['bash', 'pwsh'], selfRestored: false, lateWrites: false },
      }),
    },
  ]
  const range = combineRange(1, 2, reads, { kind: 'absent' })
  assert.deepEqual(range.opaqueTools, ['pwsh', 'mcp__netcatty__exec', 'bash'])
})

test('the first problem wins, and a swept start is explained by the boundary', () => {
  const reads: TurnRead[] = [
    { turn: 2, state: 'missing' },
    { turn: 3, state: 'corrupt' },
    { turn: 4, state: 'ok', stored: record({ turn: 4 }) },
  ]
  assert.equal(combineRange(2, 4, reads, { kind: 'absent' }).integrity.kind, 'unknown')
  assert.equal(combineRange(2, 4, reads, { kind: 'corrupt' }).integrity.kind, 'corrupt')
  const swept = combineRange(1, 4, reads, {
    kind: 'valid',
    boundary: { version: 1, sessionId: 's', retainedFromTurn: 2 },
  })
  assert.equal(swept.integrity.kind, 'swept')
  assert.deepEqual(swept.snapshots.map(stored => stored.turn), [4], 'trustworthy Turns are still returned')
})
