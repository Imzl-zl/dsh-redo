/**
 * Single client-side confirmation decision table and Host refusal localization.
 *
 * Pure module (zero React or DOM imports): every confirmation button set and
 * file-status note is derived here once from `(pending.fileChanges, evidence)`,
 * so the confirmation panel never renders dead-end file-restore buttons for
 * plain, read-only, shell-only, swept, or corrupt spans, and never flashes
 * destructive file buttons while C2 evidence is still loading.
 *
 * Note: single confirmation truth table — see docs/adr/0002-capability-seat-and-confirm-policy.md
 *
 * @module dsh-redo/client/confirm-policy
 */

import { parseHostRefusal } from '../protocol.ts'
import type { EvidencePath, IndexEvidence } from './index-evidence.ts'
import type { RedoKey } from './locales.ts'
import type { OperationFailure, PendingAction } from './operations.ts'

/** The seven mutually exclusive confirmation file-action modes. */
export type ConfirmFileMode =
  /** Event window proved no tool ran in this span (C2 query skipped). */
  | 'none'
  /** C2 index query is in flight. */
  | 'checking'
  /** Full range proven complete with captured local pre-states (`candidates > 0`). */
  | 'available'
  /** C2 read the full range and proved zero file changes (`no-snapshot / plain`). */
  | 'clean'
  /** Captured local candidates exist (`candidates > 0`) but the range is incomplete. */
  | 'partial'
  /** Confirmed zero usable snapshots (`tools-without-capture`, `swept`, or `corrupt`). */
  | 'unrestorable'
  /** C2 unavailable, refused, or inconclusive; submit-time Host preflight decides. */
  | 'unknown'

/** Localized note key + interpolation parameters for the confirmation panel. */
export interface ConfirmNote {
  readonly key: RedoKey
  readonly params?: Record<string, unknown>
  /** Complete tool names; the presenter derives the localized interpolation. */
  readonly toolNames?: readonly string[]
}

/** What the confirmation panel renders for one pending action's file choices. */
export interface ConfirmPolicy {
  readonly mode: ConfirmFileMode
  /** Show the strict combined button (`撤回并还原文件` / `重新生成并还原文件`). */
  readonly allowStrictRestore: boolean
  /** Show the loose file-only restore button (`仅还原文件` / `仅还原已捕获文件`). */
  readonly allowLooseRestore: boolean
  /** Single file-status note to render, or undefined when none applies. */
  readonly note: ConfirmNote | undefined
  /** Path-level preview carried from the readable index, when any paths were captured. */
  readonly paths?: readonly EvidencePath[]
}

/** Translation function shape consumed from the slot's locale prop. */
export type RedoTranslate = (key: RedoKey, params?: Record<string, unknown>) => string

/**
 * Derive the confirmation panel's file-action buttons and status note.
 * @param pending - the captured pending action (only `fileChanges` is inspected).
 * @param evidence - the current C2 evidence for that span, or `undefined` while loading.
 * @returns the single authoritative confirmation policy.
 */
export function resolveConfirmPolicy(
  pending: Pick<PendingAction, 'fileChanges'>,
  evidence: IndexEvidence | undefined,
): ConfirmPolicy {
  const toolNames = evidence?.opaqueTools === undefined || evidence.opaqueTools.length === 0
    ? undefined
    : evidence.opaqueTools
  const withPaths = (policy: ConfirmPolicy): ConfirmPolicy => {
    const paths = evidence?.paths
    return paths === undefined || paths.length === 0 ? policy : { ...policy, paths }
  }
  if (pending.fileChanges === 'none') {
    return withPaths({ mode: 'none', allowStrictRestore: false, allowLooseRestore: false, note: undefined })
  }
  if (evidence === undefined) {
    return withPaths({
      mode: 'checking',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: { key: 'confirm.snapshotsChecking' },
    })
  }
  if (evidence.state === 'available') {
    return withPaths({
      mode: 'available',
      allowStrictRestore: true,
      allowLooseRestore: true,
      note: { key: 'confirm.snapshots', params: { count: evidence.candidates } },
    })
  }
  if (evidence.state === 'no-snapshot') {
    if (evidence.reason === 'plain') {
      return withPaths({
        mode: 'clean',
        allowStrictRestore: false,
        allowLooseRestore: false,
        note: { key: 'confirm.snapshotsClean' },
      })
    }
    if (evidence.reason === 'unverified') {
      return withPaths({
        mode: 'unrestorable',
        allowStrictRestore: false,
        allowLooseRestore: false,
        note: { key: 'confirm.snapshotsUnverified' },
      })
    }
    return withPaths({
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: toolNames === undefined
        ? { key: evidence.reason === 'unrestorable' ? 'confirm.snapshotsBlocked' : 'confirm.snapshotsNone' }
        : { key: 'confirm.snapshotsNoneTools', toolNames },
    })
  }
  if (evidence.state === 'partial') {
    return withPaths({
      mode: 'partial',
      allowStrictRestore: false,
      allowLooseRestore: true,
      note: toolNames === undefined
        ? { key: 'confirm.snapshotsPartial', params: { count: evidence.candidates } }
        : {
            key: 'confirm.snapshotsPartialTools',
            params: { count: evidence.candidates },
            toolNames,
          },
    })
  }
  if (evidence.integrity.kind === 'swept') {
    return withPaths({
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: toolNames === undefined
        ? { key: 'confirm.snapshotsSwept' }
        : { key: 'confirm.snapshotsSweptTools', toolNames },
    })
  }
  if (evidence.integrity.kind === 'corrupt') {
    return withPaths({
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: toolNames === undefined
        ? { key: 'confirm.snapshotsCorrupt' }
        : { key: 'confirm.snapshotsCorruptTools', toolNames },
    })
  }
  return withPaths({
    mode: 'unknown',
    allowStrictRestore: true,
    allowLooseRestore: true,
    note: toolNames === undefined
      ? { key: 'confirm.snapshotsUnknown' }
      : { key: 'confirm.snapshotsUnknownTools', toolNames },
  })
}

/**
 * Translate one {@link OperationFailure} into localized user-facing text.
 *
 * Known Host refusal strings are parsed via {@link parseHostRefusal} and mapped
 * to concise `zh`/`en` copy; unrecognized Host messages pass through verbatim so
 * diagnostics are never hidden.
 *
 * @param failure - the failed operation record.
 * @param t - the slot's locale translator.
 * @returns user-facing error text.
 */
export function localizeFailure(failure: OperationFailure, t: RedoTranslate): string {
  if (failure.code === 'not-open') return t('error.notOpen')
  if (failure.code === 'command') return t('error.command')
  if (failure.code === 'attachment') return t('error.attachment')
  if (failure.code === 'attachment-busy') return t('error.attachmentBusy')
  if (failure.code === 'superseded') return t('error.superseded')
  if (failure.code === 'running') return t('error.running')
  if (failure.code === 'changed') return t('error.changed')
  if (failure.code === 'draft') return t('error.draft')
  if (failure.message === undefined || failure.message === '') return t('error.rejected')

  const refusal = parseHostRefusal(failure.message)
  if (refusal === undefined) return failure.message

  switch (refusal.kind) {
    case 'retry-not-admitted':
      return t('error.retryNotAdmitted')
    case 'incomplete-range':
      switch (refusal.reason) {
        case 'opaque-tool':
          return t('error.refusal.opaqueTool', { tools: refusal.tools ?? '' })
        case 'late-writes':
          return t('error.refusal.lateWrites')
        case 'unobserved':
          return t('error.refusal.unobserved')
        case 'self-restored':
          return t('error.refusal.selfRestored')
        case 'pre-coverage':
          return t('error.refusal.preCoverage')
        case 'swept':
          return t('error.refusal.swept')
        case 'missing-index':
          return t('error.refusal.missingIndex')
        case 'corrupt':
          return t('error.refusal.corrupt')
        case 'other':
          return t('error.refusal.incomplete', { detail: refusal.detail })
      }
    case 'no-snapshots':
      return t('error.refusal.noSnapshots')
    case 'swept':
      return t('error.refusal.swept')
    case 'corrupt':
      return t('error.refusal.corrupt')
    case 'partial-skip':
      return t('error.refusal.partialSkip', {
        skipped: refusal.skipped,
        total: refusal.total,
        detail: refusal.detail,
      })
    case 'store-readonly':
      return refusal.reason === 'held' ? t('error.refusal.storeHeld') : t('error.refusal.storeUnavailable')
    case 'busy-or-raced':
      if (refusal.reason === 'busy') return t('error.refusal.busy')
      if (refusal.reason === 'running') return t('error.running')
      if (refusal.reason === 'queued') return t('error.refusal.queued')
      return t('error.refusal.raced')
  }
}
