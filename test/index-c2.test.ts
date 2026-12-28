/**
 * The C2 contract end to end: the Host writes an index, the page reads it.
 *
 * Both halves are tested on their own, and both of them are "correct" in ways that
 * could still disagree: the Host writes to `index-format.ts` addresses, the page
 * joins a root the Host published with the separator the Host reported, and the
 * two meet only on a filesystem. A wrong separator, a doubled root, a mangled
 * Session name or a page loop that stops one byte early would each pass every unit
 * test and fail here.
 *
 * So this test does what the product does: `TurnCapture` captures a real file
 * under a real store root, and `queryIndexEvidence` — through `makeReadPage`, with
 * the Session scope authorized once — reads those bytes back and answers. The
 * file service is a stand-in for the client Remote, but everything between the two
 * modules is real.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-workspace-files/remote'

import { TurnCapture, recordEmptyTurn, sweepRetention, whenRecorded } from '../src/record.ts'
import { queryIndexEvidence } from '../src/client/index-evidence.ts'
import { evidenceReadPage, makeReadPage, storePath, workspaceFilesOf, type WorkspaceFilesFace } from '../src/client/index-source.ts'
import type { TurnCoverage } from '../src/index-format.ts'
import { boundaryRelativePath, indexRelativePath } from '../src/index-format.ts'
import { afterOf } from './support/after.ts'

const OBSERVED: TurnCoverage = {
  observedFromStart: true,
  opaqueTools: [],
  selfRestored: false,
  lateWrites: false,
}

/**
 * A store config whose root is a real temporary directory.
 *
 * The shape is the Host's own (`root` + `maxBytes`); a config with other field
 * names would silently capture nothing, which is why this test uses the real one.
 */
function storeConfig(root: string) {
  return { root, maxBytes: 1024 * 1024 }
}

/**
 * A file service that serves the store's own files, one byte window at a time.
 *
 * The window is deliberately smaller than the files so the page loop has to page,
 * and the offsets are answered exactly as the real Remote answers them.
 */
function fileService(root: string): WorkspaceFilesFace {
  return {
    async readBytes(sessionId, path, options) {
      const normalized = path.replace(/\\/gu, '/')
      if (!normalized.includes(`/index/${sessionId}/`)) {
        throw Object.assign(new Error(`${path} is outside the Session scope`), { code: 'workspace-file/denied' })
      }
      // The real Remote answers a missing file with a coded error; a bare ENOENT
      // would be classified as a refusal and hide a genuinely absent boundary.
      let handle
      try {
        handle = await open(path, 'r')
      } catch (error: unknown) {
        if ((error as { code?: string }).code === 'ENOENT') {
          return { ok: false, error: { code: 'workspace-file/not-found', message: path + ' is missing' } }
        }
        throw error
      }
      try {
        const info = await handle.stat()
        const offset = options.range?.offset ?? 0
        const length = options.range?.length ?? info.size
        const buffer = Buffer.alloc(Math.min(length, Math.max(0, info.size - offset)))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
        const data = new Uint8Array(buffer.subarray(0, bytesRead))
        return { ok: true, value: { offset, data, eof: offset + bytesRead >= info.size } }
      } finally {
        await handle.close()
      }
    },
  }
}

test('an index the Host wrote is read back by the page as available evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-c2'
  try {
    const config = storeConfig(root)
    await mkdir(join(root, 'work'), { recursive: true })
    const file = join(root, 'work', 'notes.txt')
    await writeFile(file, 'after the write')
    await writeFile(file, 'before the write')

    // The Host's own capture path: reserve a copy, then close the Turn.
    const capture = new TurnCapture(config as never, sessionId, 1, () => {})
    capture.capture(file)
    await capture.settled()
    await writeFile(file, 'after the write')
    capture.recordAfter(file, await afterOf(file))
    await capture.close(OBSERVED)
    await recordEmptyTurn(config as never, sessionId, 2, OBSERVED)

    // The separator is the one the Host would report for this filesystem, because
    // that is exactly what the boot row carries.
    const boot = {
      schema: 1 as const,
      snapshotRoot: root,
      pathSeparator: process.platform === 'win32' ? '\\' as const : '/' as const,
    }
    // The page addresses what the Host wrote — asserted, not assumed.
    assert.equal(storePath(boot, indexRelativePath(sessionId, 1)), join(root, 'index', sessionId, '1.json'))
    await assert.doesNotReject(readFile(storePath(boot, indexRelativePath(sessionId, 1)) as string))

    const descriptors = new Map(TYPERT_REMOTE.descriptors.map(item => [`${item.namespace}/${item.method}`, item]))
    const method = descriptors.get('workspaceFiles/readBytes')
    assert.ok(method)
    const schemas = method.parameters.map(parameter => {
      assert.equal(parameter.codec.mode, 'strict')
      return parameter.codec.create()
    })
    const disk = fileService(root)
    const remote = {
      async readBytes(id: string, address: string | { path: string }, options: Parameters<WorkspaceFilesFace['readBytes']>[2], signal: AbortSignal) {
        const args = [id, address, options]
        schemas.forEach((schema, index) => schema.parse(args[index]))
        return disk.readBytes(id, typeof address === 'string' ? address : address.path, options, signal)
      },
    }
    const services = new Map<string, unknown>([['typert', { remotes: descriptors }], ['remote:workspaceFiles', remote]])
    const { readPage, available } = evidenceReadPage(workspaceFilesOf(services), sessionId, boot)
    const evidence = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 2,
      readPage,
      signal: new AbortController().signal,
      limits: { pageBytes: 64 },
    })
    assert.equal(available, true)
    assert.equal(evidence.state, 'available', JSON.stringify(evidence))
    assert.equal(evidence.candidates, 1, 'one path has a captured pre-state')
    assert.equal(evidence.integrity.kind, 'complete')

    // The same span, read with the page loop unable to page (a 1-byte window), must
    // still work: the loop is what the budget is spent on, not correctness.
    const slow = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 2,
      readPage: makeReadPage(fileService(root), sessionId, boot),
      signal: new AbortController().signal,
      limits: { pageBytes: 1 },
    })
    assert.equal(slow.state, 'available', JSON.stringify(slow))
    assert.equal(slow.candidates, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a store the page cannot address answers unknown, not "no snapshots"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-c2-missing'
  try {
    const config = storeConfig(root)
    await recordEmptyTurn(config as never, sessionId, 1, OBSERVED)

    // A root that is not this store: the page looks in the wrong place, and a
    // silent "nothing here" answer would be the worst outcome. (The separator is
    // not the lever — `\` is correct on Windows and `/` on POSIX.)
    const wrong = { schema: 1 as const, snapshotRoot: join(root, 'elsewhere'), pathSeparator: '/' as const }
    const evidence = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: makeReadPage(fileService(root), sessionId, wrong),
      signal: new AbortController().signal,
    })
    assert.equal(evidence.state, 'unknown', JSON.stringify(evidence))
    assert.match(evidence.detail ?? '', /no index|cannot prove|missing/u)

    // And the same span addressed correctly is a readable "nothing changed".
    const right = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const ok = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: makeReadPage(fileService(root), sessionId, right),
      signal: new AbortController().signal,
    })
    assert.equal(ok.state, 'no-snapshot', JSON.stringify(ok))
    assert.equal(ok.reason, 'plain')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the Session scope is authorized once for a whole query', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-c2-scope'
  try {
    const config = storeConfig(root)
    for (const turn of [1, 2, 3]) await recordEmptyTurn(config as never, sessionId, turn, OBSERVED)

    let reads = 0
    const base = fileService(root)
    const counting: WorkspaceFilesFace = {
      async readBytes(id, path, options, signal) {
        reads += 1
        // Every call names the Session it speaks for: the Remote authorizes per
        // call, so a missing id would be a request nobody can authorize.
        assert.equal(id, sessionId)
        return base.readBytes(id, path, options, signal)
      },
    }
    const evidence = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 3,
      readPage: makeReadPage(counting, sessionId, { schema: 1, snapshotRoot: root, pathSeparator: '/' }),
      signal: new AbortController().signal,
    })
    assert.equal(evidence.state, 'no-snapshot')
    assert.ok(reads >= 3, `every index page reads through the Remote, got ${String(reads)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a boundary the Host advanced is read as a swept span, not as corruption', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-c2-boundary'
  try {
    const config = storeConfig(root)
    await recordEmptyTurn(config as never, sessionId, 4, OBSERVED)
    const boundary = join(root, boundaryRelativePath(sessionId))
    await writeFile(boundary, JSON.stringify({ version: 1, sessionId, retainedFromTurn: 3 }))

    const evidence = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 4,
      readPage: makeReadPage(fileService(root), sessionId, { schema: 1, snapshotRoot: root, pathSeparator: '/' }),
      signal: new AbortController().signal,
    })
    assert.equal(evidence.integrity.kind, 'swept', JSON.stringify(evidence))
    // Retention reclaimed the early Turns: nothing is left to put back, and this
    // page must not claim the span changed nothing. `unknown`, with retention named.
    assert.equal(evidence.state, 'unknown', JSON.stringify(evidence))
    assert.match(evidence.detail ?? '', /reclaim/u)
    assert.ok((await stat(boundary)).isFile())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('two Sessions in one store never see each other, and concurrent queries stay independent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  try {
    const config = storeConfig(root)
    // Two captures in one Session, one plain Turn in the other: the evidence must
    // be per-Session even though both live under the same root.
    await mkdir(join(root, 'one'), { recursive: true })
    const file = join(root, 'one', 'a.txt')
    await writeFile(file, 'content')
    const capture = new TurnCapture(config as never, 'session-one', 1, () => {})
    capture.capture(file)
    await capture.settled()
    await writeFile(file, 'changed by the turn')
    capture.recordAfter(file, await afterOf(file))
    await capture.close(OBSERVED)
    await recordEmptyTurn(config as never, 'session-two', 1, OBSERVED)
    await whenRecorded('session-one')
    await whenRecorded('session-two')

    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const readFor = (sessionId: string) => makeReadPage(fileService(root), sessionId, boot)
    const query = (sessionId: string) => queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: readFor(sessionId),
      signal: new AbortController().signal,
    })

    const [one, two] = await Promise.all([query('session-one'), query('session-two')])
    assert.equal(one.state, 'available', JSON.stringify(one))
    assert.equal(one.candidates, 1)
    // Session two never captured anything, so it must not borrow session one's
    // candidate — a path collision here would be a cross-Session leak.
    assert.equal(two.state, 'no-snapshot', JSON.stringify(two))
    assert.equal(two.candidates, 0)
    assert.equal(two.reason, 'plain')

    // Asking for a Session that has no directory at all is a query that saw too
    // little, not an empty span.
    const stranger = await query('session-unknown')
    assert.equal(stranger.state, 'unknown', JSON.stringify(stranger))

    // A second round of the same two queries, concurrently, must answer identically:
    // the page reader mints one scope per query and keeps no state between them.
    const [againOne, againTwo] = await Promise.all([query('session-one'), query('session-two')])
    assert.deepEqual(againOne, one)
    assert.deepEqual(againTwo, two)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('after the Host sweeps, the page reports the span as reclaimed instead of available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  try {
    const config = storeConfig(root)
    for (const turn of [1, 2, 3, 4]) await recordEmptyTurn(config as never, 'session-sweep', turn, OBSERVED)
    await whenRecorded('session-sweep')

    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const query = (fromTurn: number, throughTurn: number) => queryIndexEvidence({
      sessionId: 'session-sweep',
      fromTurn,
      throughTurn,
      readPage: makeReadPage(fileService(root), 'session-sweep', boot),
      signal: new AbortController().signal,
    })
    const before = await query(1, 4)
    assert.equal(before.integrity.kind, 'complete', JSON.stringify(before))

    // Keep only the newest Turn: the Host drops 1..3 and advances the boundary first.
    const report = await sweepRetention(config as never, { keepTurns: 1, keepDays: 3650 })
    assert.equal(report.unreadableIndexes, 0)

    // The claim is about deleted indexes, not only about the boundary: a stale
    // index would still be readable and would make a swept answer a lie.
    for (const turn of [1, 2, 3]) {
      await assert.rejects(
        readFile(join(root, 'index', 'session-sweep', `${String(turn)}.json`)),
        `turn ${String(turn)} was reclaimed`,
      )
    }
    const after = await query(1, 4)
    assert.equal(after.integrity.kind, 'swept', JSON.stringify(after))
    assert.equal(after.state, 'unknown', 'reclaimed Turns must not read as "nothing changed"')
    // The surviving Turn is still readable, so the query did not simply fail.
    const surviving = await query(4, 4)
    assert.notEqual(surviving.state, 'unknown', JSON.stringify(surviving))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * Stage one index directly, to isolate paging from the writer.
 *
 * The Host's writer is exercised by the other cases here; this one needs a file
 * larger than one page, and generating thousands of real captures would test the
 * snapshot writer again instead of the page loop.
 */
async function stageLargeIndex(root: string, sessionId: string, turn: number, entries: number): Promise<void> {
  const siblings = Array.from({ length: entries }, (_, index) => ({
    path: join(root, 'work', 'file-' + String(index) + '.txt'),
    side: { kind: 'file', digest: String(index).padStart(64, '0'), size: 1, binary: false },
    at: 1,
    // Staged Turns share paths; matching pre- and post-state keeps the chain
    // continuous so the paging test measures reading, not conflict rules.
    after: { kind: 'file', digest: String(index).padStart(64, '0'), size: 1, binary: false },
  }))
  const record = { sessionId, turn, entries: siblings, coverage: OBSERVED }
  await mkdir(join(root, 'index', sessionId), { recursive: true })
  await writeFile(join(root, 'index', sessionId, String(turn) + '.json'), JSON.stringify(record))
}

test('an index larger than one page reads the same through any page size, and the budget still bites', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-big'
  try {
    await stageLargeIndex(root, sessionId, 1, 1500)
    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const query = (limits: { pageBytes: number, maxTotalBytes?: number }) => queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: makeReadPage(fileService(root), sessionId, boot),
      signal: new AbortController().signal,
      limits,
    })

    const whole = await query({ pageBytes: 256 * 1024 })
    assert.equal(whole.state, 'available', JSON.stringify(whole))
    assert.equal(whole.candidates, 1500, 'every distinct path is one candidate')
    assert.equal(whole.integrity.kind, 'complete')

    // Many small pages must reach the same answer: paging is how the budget is
    // spent, never how correctness is decided.
    const paged = await query({ pageBytes: 4096 })
    assert.deepEqual(paged, whole)

    // One page of a 150 KB index is not enough content: the budget must refuse
    // rather than decode a truncated file.
    const starved = await query({ pageBytes: 4096, maxTotalBytes: 8 * 1024 })
    assert.equal(starved.state, 'unknown', JSON.stringify(starved))
    assert.match(starved.detail ?? '', /budget/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('two queries over the same Session run side by side without borrowing each other', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-parallel'
  try {
    await stageLargeIndex(root, sessionId, 1, 200)
    await stageLargeIndex(root, sessionId, 2, 200)
    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const query = (fromTurn: number, throughTurn: number) => queryIndexEvidence({
      sessionId,
      fromTurn,
      throughTurn,
      readPage: makeReadPage(fileService(root), sessionId, boot),
      signal: new AbortController().signal,
      limits: { pageBytes: 1024 },
    })

    const [first, second, overlap] = await Promise.all([query(1, 1), query(2, 2), query(1, 2)])
    assert.equal(first.candidates, 200)
    assert.equal(second.candidates, 200)
    // Both Turns stage the same paths, and candidates are distinct paths: a span
    // over two Turns that agree on every path is still 200 candidates, not 400.
    assert.equal(overlap.candidates, 200, 'candidates are distinct paths, not entries')
    assert.equal(first.state, 'available')
    assert.equal(second.state, 'available')
    assert.equal(overlap.state, 'available')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a query cancelled mid-read answers unknown and leaves nothing behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-cancel'
  try {
    await stageLargeIndex(root, sessionId, 1, 60)
    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const inner = makeReadPage(fileService(root), sessionId, boot)

    let reads = 0
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const controller = new AbortController()
    // The first page waits for the test, the way a slow or dropped connection does.
    const readPage: typeof inner = async (path, offset, length, signal) => {
      reads += 1
      if (reads === 1) await gate
      signal.throwIfAborted()
      return inner(path, offset, length, signal)
    }

    const pending = queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage,
      signal: controller.signal,
      limits: { pageBytes: 512 },
    })
    // Abort while a page is in flight, then let the reader return.
    controller.abort()
    release()
    const evidence = await pending
    assert.equal(evidence.state, 'unknown', JSON.stringify(evidence))
    assert.match(evidence.detail ?? '', /cancel/iu)
    const afterAbort = reads

    // Nothing keeps reading after a cancellation, and a fresh query on the same
    // store still works: a cancelled read leaves no lock, scope or timer behind.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(reads, afterAbort, 'no page may be requested after the abort')
    // And the same must hold when the abort lands during an index page, not the
    // boundary: the failure is still the cancellation, not "an index could not be
    // read".
    let secondReads = 0
    let releaseSecond = () => {}
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })
    const secondController = new AbortController()
    const secondReader: typeof inner = async (path, offset, length, signal) => {
      secondReads += 1
      if (secondReads === 2) await secondGate
      signal.throwIfAborted()
      return inner(path, offset, length, signal)
    }
    const midIndex = queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: secondReader,
      signal: secondController.signal,
      limits: { pageBytes: 512 },
    })
    secondController.abort()
    releaseSecond()
    const duringIndex = await midIndex
    assert.equal(duringIndex.state, 'unknown', JSON.stringify(duringIndex))
    assert.match(duringIndex.detail ?? '', /cancel/iu)

    const fresh = await queryIndexEvidence({
      sessionId,
      fromTurn: 1,
      throughTurn: 1,
      readPage: inner,
      signal: new AbortController().signal,
      limits: { pageBytes: 4096 },
    })
    assert.equal(fresh.state, 'available', JSON.stringify(fresh))
    assert.equal(fresh.candidates, 60)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a page that claims more content but serves none ends the query instead of spinning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redo-c2-'))
  const sessionId = 'session-empty-page'
  try {
    await stageLargeIndex(root, sessionId, 1, 4)
    const boot = { schema: 1 as const, snapshotRoot: root, pathSeparator: '/' as const }
    const inner = makeReadPage(fileService(root), sessionId, boot)
    let served = 0
    // A broken transport: an empty page that never reports EOF. Without the guard
    // the page loop would request offset 0 forever — a hang, not a wrong answer.
    const readPage: typeof inner = async (path, offset, length, signal) => {
      served += 1
      if (served === 1) return inner(path, offset, length, signal)
      return { kind: 'page', offset, data: new Uint8Array(0), eof: false }
    }
    const evidence = await Promise.race([
      queryIndexEvidence({
        sessionId,
        fromTurn: 1,
        throughTurn: 1,
        readPage,
        signal: new AbortController().signal,
        limits: { pageBytes: 512 },
      }),
      new Promise<'timeout'>(resolve => setTimeout(() => { resolve('timeout') }, 2000)),
    ])
    if (evidence === 'timeout') assert.fail('an empty non-EOF page must not spin')
    assert.equal(evidence.state, 'unknown', JSON.stringify(evidence))
    assert.match(evidence.detail ?? '', /empty page before EOF/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
