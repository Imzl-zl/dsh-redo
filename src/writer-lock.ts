/**
 * One store, one writer process.
 *
 * Snapshots are content-addressed and shared across Sessions, and a retention
 * sweep decides what to delete from what survives on disk. Two Host processes
 * sharing one `$DSH_HOME` would therefore delete each other's live copies: the
 * in-process store lock cannot see another process at all. This module closes
 * that hole the only way it can be closed without a distributed protocol — by
 * letting exactly **one** process mutate a store, and failing closed for every
 * other one.
 *
 * The rules are deliberately unglamorous:
 *
 * - acquisition is **exclusive creation** of a lock file inside the store root,
 *   so the winner is decided by the filesystem, not by a race between reads;
 * - the lock names its owner (token, pid, host) so a human can see who holds it;
 * - a process that cannot create the lock because it already exists is a
 *   **reader**, never a writer: it does not capture, publish, sweep or restore;
 * - a process that cannot create the lock for any *other* reason (permissions,
 *   unsupported filesystem) is also a reader — "cannot prove exclusivity" is
 *   not permission to write;
 * - release compares the token and removes only its own lock, and it never
 *   reclaims a lock whose owner may still be alive. A crashed lock is a job for
 *   the maintenance script, where a human confirms the owner is gone.
 *
 * Acquisition is synchronous on purpose: it runs during plugin activation, and a
 * "pending" state would leave a window in which this Host could capture a file
 * while another Host sweeps. Either the process owns the store when it starts
 * recording, or it never records.
 *
 * @module dsh-redo/writer-lock
 */

import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import type { StoreConfig } from './snapshot.ts'

/** File name of the process-lifetime writer lock inside the store root. */
export const WRITER_LOCK_FILE = 'writer.lock'

/** What one lock file records about its owner. */
export interface WriterLockRecord {
  /** Format version, so a future change cannot be read as this one. */
  readonly version: 1
  /** Random identity of this acquisition, compared on release. */
  readonly token: string
  /** Process id of the owner, for a human to check. */
  readonly pid: number
  /** Machine the owner runs on. A different host cannot be checked for liveness. */
  readonly host: string
  /** ISO timestamp of acquisition. */
  readonly startedAt: string
}

/** An acquired lock, held for this process's lifetime. */
export interface WriterLock {
  /** Identity recorded in the lock file. */
  readonly token: string
  /** Absolute path of the lock file. */
  readonly path: string
  /** Remove the lock, but only while it still names this token. */
  readonly release: () => void
}

/** The outcome of trying to become the store's writer. */
export type WriterLockOutcome =
  /** This process owns the store and may mutate it. */
  | { readonly kind: 'owner'; readonly lock: WriterLock }
  /** Another process holds it; this one must treat the store as read-only. */
  | { readonly kind: 'held'; readonly owner: WriterLockRecord | undefined; readonly detail: string }
  /** Exclusivity cannot be proven here; mutation is disabled rather than racy. */
  | { readonly kind: 'unavailable'; readonly detail: string }

/** Absolute path of one store's lock file. */
export function writerLockPath(config: StoreConfig): string {
  return join(config.root, WRITER_LOCK_FILE)
}

/**
 * Parse one lock file.
 * @param text - the file's content.
 * @returns the record, or undefined when it is not this format.
 */
export function parseWriterLock(text: string): WriterLockRecord | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1) return undefined
  if (typeof record.token !== 'string' || record.token === '') return undefined
  if (typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) return undefined
  if (typeof record.host !== 'string') return undefined
  if (typeof record.startedAt !== 'string') return undefined
  return { version: 1, token: record.token, pid: record.pid, host: record.host, startedAt: record.startedAt }
}

/**
 * Read a store's lock without taking it.
 * @param config - store root.
 * @returns the record, `null` when there is no lock, or `'unreadable'`.
 */
export function inspectWriterLock(config: StoreConfig): WriterLockRecord | null | 'unreadable' {
  let text: string
  try {
    text = readFileSync(writerLockPath(config), 'utf8')
  } catch (error: unknown) {
    // ENOENT: no lock. ENOTDIR: the store root is not a directory, so there is no
    // lock there either. Anything else is unreadable, not absent.
    if (isMissing(error) || (error as { code?: unknown }).code === 'ENOTDIR') return null
    return 'unreadable'
  }
  return parseWriterLock(text) ?? 'unreadable'
}

/**
 * Acquire this store's writer lock, or report why this process may not write.
 *
 * @param config - store root.
 * @returns owner, held, or unavailable — never "probably fine".
 */
export function acquireWriterLock(config: StoreConfig): WriterLockOutcome {
  const path = writerLockPath(config)
  const token = randomUUID()
  const record: WriterLockRecord = {
    version: 1,
    token,
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
  }
  try {
    mkdirSync(config.root, { recursive: true })
  } catch (error: unknown) {
    // The store root itself is unusable (a file in the way, no permission, a
    // read-only mount): exclusivity cannot be proven, so mutation is refused.
    return {
      kind: 'unavailable',
      detail: `cannot create ${config.root}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  let handle: number
  try {
    // `wx` is the whole race: exactly one creator wins, everyone else sees EEXIST.
    handle = openSync(path, 'wx')
  } catch (error: unknown) {
    if ((error as { code?: unknown }).code === 'EEXIST') {
      const owner = inspectWriterLock(config)
      return {
        kind: 'held',
        owner: owner === null || owner === 'unreadable' ? undefined : owner,
        detail: owner === 'unreadable'
          ? `${path} exists but cannot be read as this store's lock`
          : `${path} is held by pid ${String(owner?.pid ?? '?')} on ${owner?.host ?? '?'}`,
      }
    }
    return {
      kind: 'unavailable',
      detail: `cannot create ${path}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    writeSync(handle, JSON.stringify(record), null, 'utf8')
  } finally {
    closeSync(handle)
  }
  return {
    kind: 'owner',
    lock: {
      token,
      path,
      release: () => { releaseWriterLock(config, token) },
    },
  }
}

/**
 * Remove this process's lock, and only this process's.
 *
 * A token mismatch means the lock now belongs to somebody else (this process was
 * restarted, or a human ran the maintenance script): removing it would delete a
 * live owner's protection, so the call is a no-op.
 *
 * @param config - store root.
 * @param token - the token this process recorded.
 * @returns whether the lock was removed by this call.
 */
export function releaseWriterLock(config: StoreConfig, token: string): boolean {
  const current = inspectWriterLock(config)
  if (current === null || current === 'unreadable') return false
  if (current.token !== token) return false
  try {
    unlinkSync(writerLockPath(config))
    return true
  } catch (error: unknown) {
    if (isMissing(error)) return false
    throw error
  }
}

/** Why a maintenance unlock is refused, or the record it would remove. */
export type UnlockVerdict =
  | { readonly kind: 'free'; readonly path: string }
  | { readonly kind: 'unreadable'; readonly path: string }
  | { readonly kind: 'refused'; readonly reason: string; readonly path: string; readonly owner?: WriterLockRecord }
  | { readonly kind: 'removable'; readonly path: string; readonly owner: WriterLockRecord }

/**
 * Decide whether a human may remove the lock, and say exactly what would go.
 *
 * There is no time-based reclamation: a lock older than an hour is still a lock,
 * and a pid that looks dead may have been reused. The only facts this can check
 * are the ones it can check — same host and a pid that no longer answers — and a
 * different host or an unreadable record is refused rather than guessed at.
 *
 * @param config - store root.
 * @param token - the token the operator read from `status`; must match.
 * @param alive - pid liveness probe, injected so the decision is testable.
 * @returns the verdict, with the exact path and owner.
 */
export function unlockVerdict(
  config: StoreConfig,
  token: string,
  alive: (pid: number) => boolean,
): UnlockVerdict {
  const path = writerLockPath(config)
  const current = inspectWriterLock(config)
  if (current === null) return { kind: 'free', path }
  if (current === 'unreadable') return { kind: 'unreadable', path }
  if (current.token !== token) {
    return {
      kind: 'refused',
      reason: `the token does not match the lock (lock has ${current.token})`,
      path,
      owner: current,
    }
  }
  if (current.host !== hostname()) {
    return {
      kind: 'refused',
      reason: `the owner runs on ${current.host}; this host cannot check whether it is alive`,
      path,
      owner: current,
    }
  }
  if (alive(current.pid)) {
    return { kind: 'refused', reason: `pid ${String(current.pid)} is still running`, path, owner: current }
  }
  return { kind: 'removable', path, owner: current }
}

/**
 * Remove a lock the verdict allowed, and nothing else.
 * @param config - store root.
 * @param token - the token the verdict was based on.
 * @param alive - pid liveness probe.
 * @returns the verdict this call acted on.
 */
export function unlockWriterLock(config: StoreConfig, token: string, alive: (pid: number) => boolean): UnlockVerdict {
  const verdict = unlockVerdict(config, token, alive)
  if (verdict.kind !== 'removable') return verdict
  unlinkSync(writerLockPath(config))
  return verdict
}

/**
 * Whether a process id currently exists.
 * @param pid - the id to probe.
 * @returns true when the process can be signalled (same-host semantics).
 */
export function processAlive(pid: number): boolean {
  try {
    // Signal 0 checks existence without touching the process.
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as { code?: unknown }).code === 'EPERM'
  }
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}
