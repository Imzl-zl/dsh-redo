/**
 * What a Session's snapshot index can say, read from the page.
 *
 * The confirmation panel wants to tell the user "there are snapshots for this
 * span" *before* they commit to a permanent action. It cannot ask the Host to run
 * its restore pre-flight for that: that would put a visible command card in the
 * timeline for a question nobody asked, and it would let the panel promise
 * something the strict apply later refuses. So the page reads the **same index
 * files** the Host writes, through its own Session-scoped file access, and decodes
 * them with the same rules (`index-format.ts`).
 *
 * The answer is therefore **index evidence**, not a restore guarantee:
 *
 * - the decode, the address layout and the completeness rule are the Host's own,
 *   shared by import, so the two halves cannot disagree about what a span proves;
 * - what the page cannot prove is *this process's* future — path identity,
 *   permissions, copy bytes — and the panel says so;
 * - a read that fails, a range that is too large, a page that moved, or a
 *   deadline that passed all answer `unknown`, never a guess.
 *
 * Reads are bounded on purpose. One confirmation starts **one** query with one
 * `AbortController`: at most 128 indexes, 1 MiB per index, 8 MiB of content in
 * total, 4 concurrent reads, 8 seconds. These are read budgets, not snapshot
 * expiry: a snapshot that is older than a day is still a snapshot.
 *
 * @module dsh-redo/client/index-evidence
 */

import {
  boundaryRelativePath, combineRange, indexRelativePath, parseBoundary, parseStoredSnapshot, turnIssue,
  type BoundaryRead, type RangeIntegrity, type StoredSnapshot, type TurnRead,
} from '../index-format.ts'

/** The default read budget for one confirmation. */
export interface EvidenceLimits {
  /** Most Turn indexes one query reads. */
  readonly maxIndexes: number
  /** Most bytes one index may occupy before the query gives up. */
  readonly maxIndexBytes: number
  /** Most bytes all indexes together may occupy. */
  readonly maxTotalBytes: number
  /** Reads in flight at once. */
  readonly concurrency: number
  /** Wall-clock budget for the whole query. */
  readonly deadlineMs: number
  /** Bytes requested per page. */
  readonly pageBytes: number
}

/** The budgets one query runs with. */
export const DEFAULT_LIMITS: EvidenceLimits = {
  maxIndexes: 128,
  maxIndexBytes: 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  concurrency: 4,
  deadlineMs: 8000,
  pageBytes: 64 * 1024,
}

/** One page of one file, as the Session-scoped file access answers. */
export type PageOutcome =
  /** Bytes at `offset`, and whether they reached the end of the file. */
  | { readonly kind: 'page'; readonly offset: number; readonly data: Uint8Array; readonly eof: boolean }
  /** The file does not exist. */
  | { readonly kind: 'missing' }
  /** The read was refused, or failed for a reason the query cannot use. */
  | { readonly kind: 'denied'; readonly detail: string }

/**
 * Read one page of one file inside the Session's own file scope.
 *
 * Injected rather than imported: the transport is a Remote face this module must
 * not depend on, and a test needs to be able to serve pages from memory.
 */
export type ReadPage = (
  path: string,
  offset: number,
  length: number,
  signal: AbortSignal,
) => Promise<PageOutcome>

/** Why one index file could not be used. */
export type IndexRefusal = 'missing' | 'corrupt' | 'too-large' | 'denied'

/** Why one read could not be used as a record. */
type IndexReadState = 'ok' | 'missing' | 'corrupt' | 'too-large' | 'denied' | 'moved'

/** What one index read produced. */
interface IndexReadResult {
  readonly state: IndexReadState
  /** The decoded index, when `state` is `ok`. */
  readonly stored?: StoredSnapshot
  /** Why it was refused, for the evidence detail. */
  readonly detail?: string
  /** Bytes this read consumed, for the total budget. */
  readonly bytes: number
}

/** How much of the span the page could actually read. */
export type EvidenceState =
  /** Every Turn of the span is accounted for, with local pre-state to offer. */
  | 'available'
  /** Some of the span is readable, but it is known to be incomplete. */
  | 'partial'
  /** The records were read and hold no local pre-state at all. */
  | 'no-snapshot'
  /** Not enough positive evidence: failure, budget, or a moving target. */
  | 'unknown'

/** Why a span has no snapshots, which the panel phrases differently. */
export type NoSnapshotReason =
  /** No tool ran in the span, so nothing could have changed. */
  | 'plain'
  /** Tools ran but nothing was captured: a shell command, or an opaque tool. */
  | 'tools-without-capture'

/** What the panel shows about one span's snapshot evidence. */
export interface IndexEvidence {
  /** The state the panel renders. */
  readonly state: EvidenceState
  /** Distinct paths with a captured pre-state, when the span was readable. */
  readonly candidates: number
  /** The span's completeness, from the shared reducer. */
  readonly integrity: RangeIntegrity
  /** Why there is no snapshot, for the two `no-snapshot` cases. */
  readonly reason?: NoSnapshotReason
  /** Readable Turn records whose tools may have changed files without capture. */
  readonly opaqueTools?: readonly string[]
  /** A short explanation for the user, when the state is not `available`. */
  readonly detail?: string
}

/** Everything one query needs. */
export interface EvidenceQuery {
  /** Session whose index files are read. */
  readonly sessionId: string
  /** First Turn of the span. */
  readonly fromTurn: number
  /** Last closed Turn of the span. */
  readonly throughTurn: number
  /** Session-scoped page reader. */
  readonly readPage: ReadPage
  /** Cancellation for the whole query. */
  readonly signal: AbortSignal
  /** Budget overrides, for a narrower or wider confirmation. */
  readonly limits?: Partial<EvidenceLimits>
  /** Clock, injected so the deadline is testable. */
  readonly now?: () => number
}

/**
 * Decode bytes as UTF-8 text.
 * @param data - raw bytes.
 * @returns the text.
 */
function decodeText(data: Uint8Array): string {
  return new TextDecoder().decode(data)
}

/**
 * Read one whole file under a byte cap, page by page, verifying continuity.
 *
 * The checks are the point: a page whose `offset` is not the one that was asked
 * for, a file that grew or shrank between pages, and a file that reaches the cap
 * without reaching EOF all mean the bytes cannot be trusted — and an untrusted
 * index must not be decoded as if it were a record.
 *
 * @param path - file to read.
 * @param readPage - the page reader.
 * @param signal - cancellation.
 * @param limits - budgets to respect.
 * @returns the bytes and whether they were trustworthy.
 */
async function readWholeFile(
  path: string,
  readPage: ReadPage,
  signal: AbortSignal,
  limits: EvidenceLimits,
): Promise<{ readonly kind: 'ok'; readonly data: Uint8Array } | { readonly kind: IndexRefusal | 'moved'; readonly detail: string; readonly bytes: number }> {
  const chunks: Uint8Array[] = []
  let offset = 0
  let bytes = 0
  while (true) {
    signal.throwIfAborted()
    const page = await readPage(path, offset, limits.pageBytes, signal)
    if (page.kind === 'missing') return { kind: 'missing', detail: `${path} is missing`, bytes }
    if (page.kind === 'denied') return { kind: 'denied', detail: page.detail, bytes }
    if (page.offset !== offset) {
      return { kind: 'moved', detail: `${path} answered offset ${String(page.offset)} for ${String(offset)}`, bytes }
    }
    bytes += page.data.byteLength
    if (bytes > limits.maxIndexBytes) {
      return { kind: 'too-large', detail: `${path} exceeds ${String(limits.maxIndexBytes)} bytes`, bytes }
    }
    chunks.push(page.data)
    if (page.eof) break
    if (page.data.byteLength === 0) {
      // A non-EOF empty page would loop forever; a file that claims more content
      // than it serves is not readable.
      return { kind: 'moved', detail: `${path} served an empty page before EOF`, bytes }
    }
    offset += page.data.byteLength
  }
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let written = 0
  for (const chunk of chunks) {
    joined.set(chunk, written)
    written += chunk.byteLength
  }
  return { kind: 'ok', data: joined }
}

/**
 * Read and decode one Session's boundary.
 *
 * An unreadable boundary is **not** "no boundary": it is the only evidence of
 * which Turns retention reclaimed, so a failure here is reported as this span's
 * problem instead of being read as a complete range.
 *
 * @param sessionId - owning Session.
 * @param readPage - the page reader.
 * @param signal - cancellation.
 * @param limits - budgets.
 * @returns the boundary read, and whether the read itself failed.
 */
async function readBoundaryEvidence(
  sessionId: string,
  readPage: ReadPage,
  signal: AbortSignal,
  limits: EvidenceLimits,
): Promise<{ readonly read: BoundaryRead, readonly failure?: string }> {
  const path = boundaryRelativePath(sessionId)
  const whole = await readWholeFile(path, readPage, signal, limits)
  if (whole.kind === 'missing') return { read: { kind: 'absent' } }
  if (whole.kind !== 'ok') return { read: { kind: 'absent' }, failure: whole.detail }
  let value: unknown
  try {
    value = JSON.parse(decodeText(whole.data))
  } catch {
    return { read: { kind: 'corrupt' } }
  }
  const boundary = parseBoundary(value, sessionId)
  return boundary === undefined ? { read: { kind: 'corrupt' } } : { read: { kind: 'valid', boundary } }
}

/**
 * Read and decode one Turn's index.
 * @param sessionId - owning Session.
 * @param turn - the Turn.
 * @param readPage - the page reader.
 * @param signal - cancellation.
 * @param limits - budgets.
 * @returns the read result, with the bytes it consumed.
 */
async function readIndex(
  sessionId: string,
  turn: number,
  readPage: ReadPage,
  signal: AbortSignal,
  limits: EvidenceLimits,
): Promise<IndexReadResult> {
  const path = indexRelativePath(sessionId, turn)
  const whole = await readWholeFile(path, readPage, signal, limits)
  if (whole.kind !== 'ok') {
    const state: IndexReadState = whole.kind
    return { state, detail: whole.detail, bytes: whole.bytes }
  }
  let value: unknown
  try {
    value = JSON.parse(decodeText(whole.data))
  } catch {
    return { state: 'corrupt', detail: `${path} is not JSON`, bytes: whole.data.byteLength }
  }
  const stored = parseStoredSnapshot(value, sessionId, turn)
  if (stored === undefined) return { state: 'corrupt', detail: `${path} is not this store's format`, bytes: whole.data.byteLength }
  return { state: 'ok', stored, bytes: whole.data.byteLength }
}


/**
 * Run tasks with a bounded number in flight.
 * @param items - the work.
 * @param limit - how many may run at once.
 * @returns results in input order.
 */
async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await task(items[index] as T)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Read one span's index evidence.
 *
 * Ordering matters: the boundary is read first, because it explains the Turns
 * that are missing by policy; the Turns follow, bounded in count and bytes; the
 * shared reducer then decides what the span proves. Every failure in between is
 * `unknown` with the reason the panel shows — never `available`.
 *
 * @param query - the span, the reader, and the budgets.
 * @returns the evidence the panel renders.
 */
export async function queryIndexEvidence(query: EvidenceQuery): Promise<IndexEvidence> {
  const limits: EvidenceLimits = { ...DEFAULT_LIMITS, ...query.limits ?? {} }
  const now = query.now ?? Date.now
  const started = now()
  const unknown = (detail: string): IndexEvidence => ({
    state: 'unknown',
    candidates: 0,
    integrity: { kind: 'unknown', detail },
    detail,
  })

  if (!Number.isSafeInteger(query.fromTurn) || !Number.isSafeInteger(query.throughTurn)) {
    return unknown('the span is not a pair of Turn numbers')
  }
  if (query.throughTurn < query.fromTurn) return unknown('the span is empty')
  const turns = query.throughTurn - query.fromTurn + 1
  if (turns > limits.maxIndexes) {
    return unknown(`the span holds ${String(turns)} Turns, above the ${String(limits.maxIndexes)}-index read budget`)
  }

  try {
    query.signal.throwIfAborted()
    const boundary = await readBoundaryEvidence(query.sessionId, query.readPage, query.signal, limits)
    // A cancellation is the user's doing, not a broken boundary: say so, and do
    // not blame a file the read never finished.
    if (query.signal.aborted) return unknown('the query was cancelled')
    if (boundary.failure !== undefined) {
      return unknown(`the retention boundary could not be read (${boundary.failure})`)
    }

    const numbers = Array.from({ length: turns }, (_, offset) => query.fromTurn + offset)
    let totalBytes = 0
    let budgetExceeded = false
    /** Reads that failed outright: the query cannot vouch for the span then. */
    const failures: string[] = []
    const reads = await mapLimited(numbers, limits.concurrency, async (turn) => {
      if (budgetExceeded) return { turn, state: 'missing' as const }
      if (now() - started > limits.deadlineMs) {
        budgetExceeded = true
        return { turn, state: 'missing' as const }
      }
      const result = await readIndex(query.sessionId, turn, query.readPage, query.signal, limits)
      totalBytes += result.bytes
      if (totalBytes > limits.maxTotalBytes) {
        budgetExceeded = true
        return { turn, state: 'missing' as const }
      }
      if (result.state === 'denied' || result.state === 'too-large' || result.state === 'moved') {
        failures.push(result.detail ?? `${String(turn)}'s index could not be read`)
        return { turn, state: 'missing' as const }
      }
      const turnRead: TurnRead = result.state === 'ok' && result.stored !== undefined
        ? { turn, state: 'ok', stored: result.stored }
        : { turn, state: result.state === 'corrupt' ? 'corrupt' : 'missing' }
      return turnRead
    })
    if (budgetExceeded) {
      return unknown(`the index query stopped inside its read budget (${String(totalBytes)} bytes read)`)
    }
    if (failures.length > 0) return unknown(failures[0] as string)

    const range = combineRange(query.fromTurn, query.throughTurn, reads, boundary.read)
    const opaqueTools = range.opaqueTools.length === 0 ? {} : { opaqueTools: range.opaqueTools }
    const candidates = new Set<string>()
    for (const snapshot of range.snapshots) {
      for (const entry of snapshot.entries) {
        if (entry.side.kind === 'file' || entry.side.kind === 'absent') candidates.add(entry.path)
      }
    }
    // The candidate count is what separates "there is something to put back" from
    // "there is nothing", which is the distinction the panel phrases.
    if (candidates.size > 0) {
      return range.integrity.kind === 'complete'
        ? { state: 'available', candidates: candidates.size, integrity: range.integrity }
        : {
            state: 'partial',
            candidates: candidates.size,
            integrity: range.integrity,
            ...opaqueTools,
            detail: range.integrity.detail,
          }
    }
    // No candidates at all. That is only "no snapshot" when the records could be
    // read: a missing or corrupt index is a query that saw too little, not a span
    // that has nothing.
    if (range.integrity.kind === 'swept') {
      // Retention reclaimed the early Turns: there is nothing left to put back,
      // and saying "nothing changed" here would be a claim the store cannot
      // support. The reducer's own detail names retention, which is the useful
      // part for the user.
      return {
        state: 'unknown',
        candidates: 0,
        integrity: range.integrity,
        ...opaqueTools,
        detail: range.integrity.detail,
      }
    }
    if (range.integrity.kind === 'corrupt') {
      return {
        state: 'unknown',
        candidates: 0,
        integrity: range.integrity,
        ...opaqueTools,
        detail: range.integrity.detail,
      }
    }
    if (reads.some(read => read.state !== 'ok')) {
      return {
        ...unknown('part of the span has no index and the store cannot prove what it changed'),
        ...opaqueTools,
      }
    }
    const reason = noSnapshotReason(range.snapshots)
    return {
      state: 'no-snapshot',
      candidates: 0,
      integrity: range.integrity,
      reason,
      ...opaqueTools,
      detail: reason === 'plain'
        ? 'no tool ran in this span, so nothing could have changed'
        : 'tools ran in this span but nothing was captured; a terminal command changes files this store cannot see',
    }
  } catch (error: unknown) {
    if (query.signal.aborted) return unknown('the query was cancelled')
    return unknown(`the index query failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Why a readable span still holds no candidates.
 *
 * The shared per-Turn rule answers it: a Turn with no issue is one whose tools
 * could only have written through the store, so an empty capture is "nothing
 * changed". A Turn with an issue is the shell/opaque case, and the panel must not
 * phrase that as "nothing changed".
 *
 * @param snapshots - the span's records.
 * @returns the reason to show.
 */
function noSnapshotReason(snapshots: readonly StoredSnapshot[]): NoSnapshotReason {
  // `turnIssue` is the Host's own rule; using it here is what keeps this answer
  // and a strict restore from disagreeing about the same span.
  return snapshots.some(snapshot => turnIssue(snapshot) !== undefined) ? 'tools-without-capture' : 'plain'
}
