/**
 * Browser UI components for dsh-redo:
 * - {@link RedoUserActions}: primary native icon buttons in `conversation.chat.user-actions` when declared;
 * - {@link RedoTurnTail}: automatic fallback action rows in `conversation.chat.turnTail` (custom user renderers or hosts without that slot);
 * - {@link RedoOperationPanel}: anchored confirmation popover (falling back to `conversation.input.dock`
 *   when no trigger anchor is connected) plus sticky busy, recovery, and feedback surface;
 * - {@link RedoFeedbackView}: dismissible status/error line with localized Host refusals.
 *
 * @module dsh-redo/client/components
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

import type { RestoreCounts } from '../protocol.ts'
import {
  excerptText, redoLayout, sameTarget, sameTargets, targetByMessageId, turnTargets,
  type RedoLayout, type RedoTarget,
} from './chat-targets.ts'
import { localizeFailure, resolveConfirmPolicy, type ConfirmPolicy, type RedoTranslate } from './confirm-policy.ts'
import type { FileChangeEvidence } from './intervals.ts'
import type {
  OperationFailure, OperationFeedback, OperationSnapshot, PendingAction, RecoveryContent,
} from './operations.ts'
import { computePopoverPlacement } from './popover-position.ts'
import type { SeatPresence, UserActionsSeatProps } from './seat-arbitration.ts'

/** The destructive modes the confirmation offers. */
export type OperationMode = 'retract' | 'retract-restore' | 'retry' | 'retry-restore' | 'restore'

/** Keep the first few opaque tool names inline; the complete list stays expandable. */
const MAX_INLINE_TOOL_NAMES = 3
/** Longer identifiers stay on one line and expose their full value through the disclosure. */
const MAX_INLINE_TOOL_CHARS = 32
/** Path-preview groups in display order. */
const PATH_GROUPS = [
  { outcome: 'restore', label: 'confirm.pathsRestore' },
  { outcome: 'remove', label: 'confirm.pathsRemove' },
  { outcome: 'unverified', label: 'confirm.pathsUnverified' },
  { outcome: 'blocked', label: 'confirm.pathsBlocked' },
] as const
/** Most path rows rendered per group; the group count still covers every path. */
const MAX_PREVIEW_PATHS = 50

/** A file restore either reports its counts or says why nothing happened. */
export type RestoreOutcome = ({ readonly ok: true } & RestoreCounts & { readonly detail?: string }) | OperationFailure

/**
 * The immutable operation store published to one seat.
 *
 * Passed as a pair of functions rather than as the store object so a slot
 * injection stays plain data and the component owns the subscription.
 */
export interface OperationFeed {
  /** Subscribe to snapshot changes. */
  readonly subscribe: (listener: () => void) => () => void
  /** @returns the current snapshot. */
  readonly snapshot: () => OperationSnapshot
}

/**
 * Shared business face injected into action seats (`RedoUserActions` and `RedoTurnTail`).
 */
export interface RedoActionInjected extends Record<string, unknown> {
  /** Count live Turns after `target`, or undefined when the window cannot say. */
  laterTurns: (target: number) => number | undefined
  /** Coarse file-change evidence read synchronously off the event window. */
  fileChanges: (target: number) => FileChangeEvidence
  /** Subscribe to whether this Session is currently generating. */
  subscribeRunning: (listener: () => void) => () => void
  /** @returns whether this Session is currently generating. */
  isRunning: () => boolean
  /** The Session's one unfinished action, shared with the dock panel. */
  operations: OperationFeed
  /** Open one anchored confirmation popover, or run an instant retry. */
  openAction: (action: PendingAction, instant: boolean) => void
  /** Close the currently open confirmation (used when clicking the active trigger button again). */
  cancel?: () => void
}

/** Business face injected into the `conversation.chat.turnTail` fallback seat. */
export interface RedoTailInjected extends RedoActionInjected {
  /** Presence of the preferred `user-actions` seat; when active, turnTail yields `null`. */
  seatPresence: SeatPresence
}

/** Full props of one `conversation.chat.user-actions` entry. */
export type RedoUserActionsProps = UserActionsSeatProps<RedoActionInjected>

/** Full props of one completed Turn's fallback tail seat. */
export type RedoTailProps = PropsRuntime<'conversation.chat.turnTail'>
  & InjectFace<RedoTailInjected>
  & PropsLocale<'redo'>

/** One composer draft id, derived from the published input actions. */
export type DraftId = Parameters<RedoTailProps['inputActions']['addAttachments']>[0][number]

/** The published input actions, as the adoption path consumes them. */
export type InputActionsFace = RedoTailProps['inputActions']

/**
 * Business face injected into the unified `conversation.input.dock` panel.
 *
 * Because `.composerSeat` stays sticky at the bottom of the viewport regardless
 * of transcript length, confirmation, running placeholder, recovered content,
 * and every status/error feedback line live here together.
 */
export interface RedoPanelInjected {
  /** The Session's one unfinished action. */
  operations: OperationFeed
  /** Carry out the open confirmation in the named mode. */
  run: (mode: OperationMode) => Promise<void>
  /** Close the open confirmation without acting. */
  cancel: () => void
  /** Put recovered text and images back into the composer. */
  adopt: (inputActions: InputActionsFace, automatic: boolean) => void
  /** Drop the recovered content the user explicitly abandoned. */
  discard: () => void
  /** Take the last outcome line away without starting another action. */
  dismiss: () => void
}

/** Full props of the unified input-dock operation panel. */
export type RedoPanelProps = PropsRuntime<'conversation.input.dock'>
  & InjectFace<RedoPanelInjected>
  & PropsLocale<'redo'>

/** Slice of composer state captured when opening a confirmation. */
interface ComposerSlice {
  readonly empty: boolean
  readonly draftRev: number
  readonly attachmentIds: readonly DraftId[]
  readonly plain: boolean
}

/** Input state fields consumed by {@link selectComposer}. */
interface ComposerInputState {
  readonly draft: string
  readonly draftRev: number
  readonly attachmentIds: readonly DraftId[]
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
}

/** Project only the adoption-CAS fields from composer state. */
function selectComposer(state: ComposerInputState): ComposerSlice {
  return {
    empty: state.draft.trim() === '' && state.attachmentIds.length === 0,
    draftRev: state.draftRev,
    attachmentIds: state.attachmentIds,
    plain: state.phase === 'plain',
  }
}

/** Equality comparator for {@link ComposerSlice} so unchanged drafts avoid rerenders. */
function sameComposer(left: ComposerSlice, right: ComposerSlice): boolean {
  return left.empty === right.empty
    && left.draftRev === right.draftRev
    && left.plain === right.plain
    && left.attachmentIds === right.attachmentIds
}

/** Capture durable message + composer facts into one {@link PendingAction}. */
function buildPendingAction(
  target: RedoTarget,
  layout: RedoLayout,
  kind: 'retry' | 'retract',
  laterTurns: (seq: number) => number | undefined,
  fileChanges: (seq: number) => FileChangeEvidence,
  composer: ComposerSlice,
  anchor?: HTMLElement,
): PendingAction {
  return {
    kind,
    messageId: target.messageId,
    target: target.seq,
    text: layout.text,
    images: layout.images,
    laterTurns: laterTurns(target.seq),
    fileChanges: fileChanges(target.seq),
    composerEmpty: composer.empty,
    draftRev: composer.plain ? composer.draftRev : undefined,
    attachmentIds: composer.attachmentIds,
    ...anchor === undefined ? {} : { anchor },
  }
}

/** Regenerate arrow icon (16×16 viewBox). */
function RetryIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6V6h-3.4"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Retract arrow icon (16×16 viewBox). */
function RetractIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.4 3.5 3.1 6.8l3.3 3.3M3.1 6.8h6.3a3.3 3.3 0 0 1 3.3 3.3v1.6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Primary user-message actions rendered inside `conversation.chat.user-actions`
 * right after the official clock and copy icon on hosts that declare the slot
 * (`0.3.0-rc.1`).
 *
 * Uses O(1) WeakMap target lookup (`targetByMessageId`) + `sameTarget` so
 * unrelated assistant streaming chunks trigger 0 rerenders of user rows.
 * Follows native `MessageIconActions` accessibility: `aria-disabled` +
 * `data-unavailable` + guarded `onClick` so hover tooltips stay reachable, and
 * `data-action-ongoing="true"` while confirming or running so hover-hidden
 * historical user rows stay visible.
 */
export function RedoUserActions({
  messageId, t, laterTurns, fileChanges, subscribeRunning, isRunning,
  operations, openAction, cancel, useInput, useChat,
}: RedoUserActionsProps) {
  const composer = useInput(selectComposer, sameComposer)
  const running = useSyncExternalStore(subscribeRunning, isRunning)
  const operation = useSyncExternalStore(operations.subscribe, operations.snapshot)
  const target = useChat(snapshot => targetByMessageId(snapshot, messageId), sameTarget)

  if (target === undefined) return null

  const layout = redoLayout(target.content)
  const editable = !layout.blockedByFile && !layout.blockedByOther
  const actionable = editable && (layout.text.trim() !== '' || layout.images.length > 0)
  const hardBlocked = running || operation.busy || operation.recovery !== undefined
  const expanded = operation.pending?.messageId === target.messageId
  const retryExpanded = expanded && operation.pending?.kind === 'retry'
  const retractExpanded = expanded && operation.pending?.kind === 'retract'
  const canRetry = actionable && !hardBlocked && (operation.pending === undefined || retryExpanded)
  const canRetract = actionable && !hardBlocked && (operation.pending === undefined || retractExpanded)
  const rowBusy = operation.busy && (operation.activeMessageId === target.messageId || operation.activeMessageId === undefined)
  const ongoing = expanded || rowBusy

  const retryTitle = running
    ? t('action.running')
    : (hardBlocked || (operation.pending !== undefined && !retryExpanded)) ? t('action.busy') : canRetry ? t('action.retryHint') : t('action.unsupported')
  const retractTitle = running
    ? t('action.running')
    : (hardBlocked || (operation.pending !== undefined && !retractExpanded)) ? t('action.busy') : canRetract ? t('action.retractHint') : t('action.unsupported')

  const open = (kind: 'retry' | 'retract', instant: boolean, anchor: HTMLElement): void => {
    if ((kind === 'retry' && retryExpanded) || (kind === 'retract' && retractExpanded)) { cancel?.(); return }
    if (!(kind === 'retry' ? canRetry : canRetract)) return
    openAction(buildPendingAction(target, layout, kind, laterTurns, fileChanges, composer, anchor), instant)
  }

  return (
    <>
      <button
        type="button"
        className="dsh-redo-action dsh-redo-icon-action"
        aria-label={t('action.retry')}
        aria-expanded={retryExpanded || undefined}
        aria-disabled={canRetry ? undefined : true}
        data-unavailable={canRetry ? undefined : true}
        data-busy={rowBusy ? true : undefined}
        data-action-ongoing={ongoing ? 'true' : undefined}
        title={retryTitle}
        onClick={(event) => {
          event.stopPropagation()
          open('retry', laterTurns(target.seq) === 0 && fileChanges(target.seq) === 'none', event.currentTarget)
        }}
      >
        <RetryIcon />
      </button>
      <button
        type="button"
        className="dsh-redo-action dsh-redo-icon-action"
        aria-label={t('action.retract')}
        aria-expanded={retractExpanded || undefined}
        aria-disabled={canRetract ? undefined : true}
        data-unavailable={canRetract ? undefined : true}
        data-busy={rowBusy ? true : undefined}
        data-action-ongoing={ongoing ? 'true' : undefined}
        title={retractTitle}
        onClick={(event) => {
          event.stopPropagation()
          open('retract', false, event.currentTarget)
        }}
      >
        <RetractIcon />
      </button>
    </>
  )
}

/**
 * Automatic fallback Turn-tail actions for hosts or themes that do not declare
 * `conversation.chat.user-actions` (custom `user` renderers, or hosts without that slot).
 *
 * Subscribes to {@link SeatPresence}: whenever `conversation.chat.user-actions`
 * is active, returns `null` so zero duplicate buttons ever appear.
 */
export function RedoTurnTail({
  turn, t, laterTurns, fileChanges, subscribeRunning, isRunning,
  operations, seatPresence, openAction, cancel, useInput, useChat,
}: RedoTailProps) {
  const userActionsActive = useSyncExternalStore(seatPresence.subscribe, seatPresence.isActive)
  const composer = useInput(selectComposer, sameComposer)
  const running = useSyncExternalStore(subscribeRunning, isRunning)
  const operation = useSyncExternalStore(operations.subscribe, operations.snapshot)
  const targets = useChat(snapshot => turnTargets(snapshot, turn.turn), sameTargets)

  if (userActionsActive) return null

  const hardBlocked = running || operation.busy || operation.recovery !== undefined
  const rows = targets.map((target) => {
    const layout = redoLayout(target.content)
    const editable = !layout.blockedByFile && !layout.blockedByOther
    const actionable = editable && (layout.text.trim() !== '' || layout.images.length > 0)
    const expanded = operation.pending?.messageId === target.messageId
    const retryExpanded = expanded && operation.pending?.kind === 'retry'
    const retractExpanded = expanded && operation.pending?.kind === 'retract'
    return {
      target,
      layout,
      canRetry: actionable && !hardBlocked && (operation.pending === undefined || retryExpanded),
      canRetract: actionable && !hardBlocked && (operation.pending === undefined || retractExpanded),
      expanded,
      retryExpanded,
      retractExpanded,
    }
  })
  if (rows.length === 0) return null

  const open = (row: (typeof rows)[number], kind: 'retry' | 'retract', instant: boolean, anchor: HTMLElement): void => {
    if ((kind === 'retry' && row.retryExpanded) || (kind === 'retract' && row.retractExpanded)) { cancel?.(); return }
    if (!(kind === 'retry' ? row.canRetry : row.canRetract)) return
    openAction(buildPendingAction(row.target, row.layout, kind, laterTurns, fileChanges, composer, anchor), instant)
  }

  return (
    <div className="dsh-redo-tail" data-dsh-redo-tail={turn.turn}>
      {rows.map((row, index) => {
        const id = row.target.messageId
        const retryTitle = running
          ? t('action.running')
          : (hardBlocked || (operation.pending !== undefined && !row.retryExpanded)) ? t('action.busy') : row.canRetry ? t('action.retryHint') : t('action.unsupported')
        const retractTitle = running
          ? t('action.running')
          : (hardBlocked || (operation.pending !== undefined && !row.retractExpanded)) ? t('action.busy') : row.canRetract ? t('action.retractHint') : t('action.unsupported')
        const ongoing = row.expanded || operation.busy
        return (
          <div key={id} className="dsh-redo-tail-entry" data-dsh-redo-target={id}>
            <div className="dsh-redo-tail-row">
              {rows.length > 1
                ? (
                  <span className="dsh-redo-tail-quote" title={row.layout.text}>
                    <span className="dsh-redo-tail-index">{index + 1}</span>
                    {excerptText(row.layout.text, row.layout, t)}
                  </span>
                )
                : null}
              <span className="dsh-redo-tail-actions">
                <button
                  type="button"
                  className="dsh-redo-action"
                  aria-label={t('action.retry')}
                  aria-expanded={row.retryExpanded || undefined}
                  title={retryTitle}
                  disabled={!row.canRetry}
                  aria-disabled={row.canRetry ? undefined : true}
                  data-unavailable={row.canRetry ? undefined : true}
                  data-busy={operation.busy ? true : undefined}
                  data-action-ongoing={ongoing ? 'true' : undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    open(row, 'retry', laterTurns(row.target.seq) === 0 && fileChanges(row.target.seq) === 'none', event.currentTarget)
                  }}
                >
                  <RetryIcon />
                  <span>{t('action.retry')}</span>
                </button>
                <button
                  type="button"
                  className="dsh-redo-action"
                  aria-label={t('action.retract')}
                  aria-expanded={row.retractExpanded || undefined}
                  title={retractTitle}
                  disabled={!row.canRetract}
                  aria-disabled={row.canRetract ? undefined : true}
                  data-unavailable={row.canRetract ? undefined : true}
                  data-busy={operation.busy ? true : undefined}
                  data-action-ongoing={ongoing ? 'true' : undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    open(row, 'retract', false, event.currentTarget)
                  }}
                >
                  <RetractIcon />
                  <span>{t('action.retract')}</span>
                </button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** One dismissible status or error line rendered in {@link RedoOperationPanel}. */
export function RedoFeedbackView({
  feedback, t, dismiss,
}: {
  readonly feedback: OperationFeedback
  readonly t: RedoTranslate
  readonly dismiss: () => void
}) {
  if (feedback.tone === 'error') {
    return (
      <div className="dsh-redo-panel-error" role="alert">
        <span className="dsh-redo-panel-status-text">{localizeFailure(feedback.failure, t)}</span>
        {/* Explicit close, never a timer: auto-dismissing hides the only explanation. */}
        <button type="button" className="dsh-redo-link" aria-label={t('feedback.dismiss')} onClick={dismiss}>
          {t('feedback.dismiss')}
        </button>
      </div>
    )
  }
  return (
    <div className="dsh-redo-panel-result" role="status">
      <div className="dsh-redo-panel-status-text">
        <p className="dsh-redo-panel-text">
          {t('restore.result', {
            restored: feedback.counts.restored,
            removed: feedback.counts.removed,
            skipped: feedback.counts.skipped,
          })}
        </p>
        {feedback.detail === undefined
          ? null
          : <p className="dsh-redo-panel-detail">{feedback.detail}</p>}
      </div>
      <button type="button" className="dsh-redo-link" aria-label={t('feedback.dismiss')} onClick={dismiss}>
        {t('feedback.dismiss')}
      </button>
    </div>
  )
}

/** Shared confirmation body rendered either in the anchored popover or the dock fallback. */
function RedoConfirmBody({
  pending, policy, confirmation, metaParts, quote, busy, t, run, cancel, inlineMeta,
}: {
  readonly pending: PendingAction
  readonly policy: ConfirmPolicy
  readonly confirmation: string
  readonly metaParts: readonly string[]
  readonly quote: string | undefined
  readonly busy: boolean
  readonly t: RedoTranslate
  readonly run: (mode: OperationMode) => Promise<void>
  readonly cancel: () => void
  readonly inlineMeta: boolean
}) {
  const hasFileActions = policy.allowStrictRestore || policy.allowLooseRestore
  const toolNames = policy.note?.toolNames ?? []
  const shownTools = toolNames.slice(0, MAX_INLINE_TOOL_NAMES)
  const hasMoreTools = toolNames.length > shownTools.length
  const mayTruncate = shownTools.some(name => name.length > MAX_INLINE_TOOL_CHARS)
  const hasFullList = hasMoreTools || mayTruncate
  const fileNote = policy.note === undefined
    ? undefined
    : t(policy.note.key, policy.note.params)
  const previewPaths = policy.paths ?? []
  const pathCountsOf = (outcome: (typeof PATH_GROUPS)[number]['outcome']): number =>
    previewPaths.filter(item => item.outcome === outcome).length
  const pathCounts = {
    restore: pathCountsOf('restore'),
    remove: pathCountsOf('remove'),
    unverified: pathCountsOf('unverified'),
    blocked: pathCountsOf('blocked'),
  }
  const pathGroups = PATH_GROUPS
    .map(group => ({
      key: group.label,
      paths: previewPaths.filter(item => item.outcome === group.outcome).map(item => item.path),
    }))
    .filter(group => group.paths.length > 0)
  const prefix = (index: number): string =>
    inlineMeta ? (index === 0 ? '· ' : ' · ') : (index === 0 ? '' : ' · ')
  return (
    <div className="dsh-redo-panel-stack">
      <div className="dsh-redo-panel-head">
        <span className="dsh-redo-panel-text">{confirmation}</span>
        {fileNote === undefined && metaParts.length === 0
          ? null
          : (
            <div className="dsh-redo-panel-meta">
              {fileNote === undefined
                ? null
                : (
                  <span className="dsh-redo-panel-note">
                    {prefix(0)}
                    {fileNote}
                  </span>
                )}
              {metaParts.map((part, index) => (
                <span key={part} className="dsh-redo-panel-note">
                  {prefix(index + (fileNote === undefined ? 0 : 1))}
                  {part}
                </span>
              ))}
            </div>
          )}
      </div>
      {toolNames.length === 0
        ? null
        : (
          <div className="dsh-redo-tool-block">
            <div className="dsh-redo-tool-names">
              {shownTools.map(name => (
                <code key={name} className="dsh-redo-tool-name" title={name}>{name}</code>
              ))}
            </div>
            {hasFullList
              ? (
                <details className="dsh-redo-tool-details">
                  <summary>
                    {hasMoreTools
                      ? t('confirm.allTools', { count: toolNames.length })
                      : t('confirm.fullToolNames')}
                  </summary>
                  <div className="dsh-redo-tool-list">
                    {toolNames.map(name => (
                      <code key={name} className="dsh-redo-tool-name" title={name}>{name}</code>
                    ))}
                  </div>
                </details>
              )
              : null}
          </div>
        )}
      {previewPaths.length === 0
        ? null
        : (
          <div className="dsh-redo-path-block">
            <div className="dsh-redo-panel-meta">
              {t('confirm.pathsSummary', pathCounts)}
            </div>
            <details className="dsh-redo-path-details">
              <summary>{t('confirm.showPaths', { count: previewPaths.length })}</summary>
              <div className="dsh-redo-path-groups">
                {pathGroups.map(group => {
                  const shown = group.paths.slice(0, MAX_PREVIEW_PATHS)
                  const omitted = group.paths.length - shown.length
                  return (
                    <div key={group.key} className="dsh-redo-path-group">
                      <div className="dsh-redo-path-group-title">{t(group.key, { count: group.paths.length })}</div>
                      <div className="dsh-redo-path-list">
                        {shown.map((path, index) => (
                          <code key={`${String(index)}:${path}`} className="dsh-redo-path" title={path}>{path}</code>
                        ))}
                        {omitted > 0
                          ? <span className="dsh-redo-path-more">{t('confirm.morePaths', { count: omitted })}</span>
                          : null}
                      </div>
                    </div>
                  )
                })}
              </div>
              <p className="dsh-redo-path-review">{t('confirm.pathsReview')}</p>
            </details>
          </div>
        )}
      {quote === undefined
        ? null
        : <p className="dsh-redo-panel-quote" title={pending.text}>{quote}</p>}
      {hasFileActions && <div className="dsh-redo-panel-meta">{t('confirm.restoreRisk')}</div>}
      <div className="dsh-redo-panel-actions">
        {policy.allowLooseRestore
          ? (
            <button
              type="button"
              className="dsh-redo-button dsh-redo-subtle dsh-redo-action-secondary"
              disabled={busy}
              onClick={() => { void run('restore') }}
            >
              {policy.mode === 'partial' ? t('restore.onlyCaptured') : t('restore.onlyFiles')}
            </button>
          )
          : null}
        <button type="button" className="dsh-redo-button dsh-redo-cancel" onClick={cancel}>
          {t('confirm.cancel')}
        </button>
        {policy.allowStrictRestore
          ? (
            <>
              <button
                type="button"
                className="dsh-redo-button dsh-redo-primary"
                disabled={busy}
                onClick={() => { void run(pending.kind === 'retry' ? 'retry' : 'retract') }}
              >
                {pending.kind === 'retry' ? t('confirm.retryOnly') : t('confirm.retractOnly')}
              </button>
              <button
                type="button"
                className="dsh-redo-button dsh-redo-danger"
                disabled={busy}
                onClick={() => { void run(pending.kind === 'retry' ? 'retry-restore' : 'retract-restore') }}
              >
                {pending.kind === 'retry' ? t('confirm.retryAndRestore') : t('confirm.retractAndRestore')}
              </button>
            </>
          )
          : (
            <button
              type="button"
              className={`dsh-redo-button ${!hasFileActions && pending.kind === 'retract' ? 'dsh-redo-danger' : 'dsh-redo-primary'}`}
              disabled={busy}
              onClick={() => { void run(pending.kind === 'retry' ? 'retry' : 'retract') }}
            >
              {hasFileActions
                ? (pending.kind === 'retry' ? t('confirm.retryOnly') : t('confirm.retractOnly'))
                : (pending.kind === 'retry' ? t('confirm.retry') : t('confirm.retract'))}
            </button>
          )}
      </div>
    </div>
  )
}

/** Floating confirmation popover portaled to `document.body` beside the clicked trigger button. */
function RedoConfirmPopover({
  anchor, title, pending, policy, confirmation, metaParts, busy, t, run, cancel, onAnchorLost,
}: {
  readonly anchor: HTMLElement
  readonly title: string
  readonly pending: PendingAction
  readonly policy: ConfirmPolicy
  readonly confirmation: string
  readonly metaParts: readonly string[]
  readonly busy: boolean
  readonly t: RedoTranslate
  readonly run: (mode: OperationMode) => Promise<void>
  readonly cancel: () => void
  readonly onAnchorLost: () => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)

  const reposition = useCallback(() => {
    const el = popoverRef.current
    if (el === null) return
    if (!anchor.isConnected) { onAnchorLost(); return }
    const placement = computePopoverPlacement(
      anchor.getBoundingClientRect(),
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    )
    el.style.top = `${String(placement.top)}px`
    el.style.left = `${String(placement.left)}px`
    el.dataset.side = placement.side
    el.dataset.align = placement.align
  }, [anchor, onAnchorLost])

  useLayoutEffect(() => {
    reposition()
  }, [reposition, pending, policy.mode, policy.note?.toolNames?.length ?? 0, policy.paths?.length ?? 0, metaParts.length])

  useEffect(() => {
    const el = popoverRef.current
    el?.focus({ preventScroll: true })
    const onScrollOrResize = (): void => { reposition() }
    window.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
    let resizeObserver: ResizeObserver | undefined
    if (el !== null && typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => { reposition() })
      resizeObserver.observe(el)
    }
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
      resizeObserver?.disconnect()
    }
  }, [reposition, pending])

  useEffect(() => {
    const onPointerDown = (event: Event): void => {
      if (busy) return
      const target = event.target as Node | null
      if (target === null) return
      if (popoverRef.current?.contains(target)) return
      if (anchor.contains(target)) return
      cancel()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      cancel()
      if (anchor.isConnected) anchor.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [anchor, busy, cancel])

  return createPortal(
    <div
      ref={popoverRef}
      className="dsh-redo-popover"
      role="dialog"
      aria-modal="false"
      aria-label={title}
      aria-busy={busy || undefined}
      tabIndex={-1}
      data-dsh-redo-popover=""
      data-dsh-redo-confirm=""
    >
      <RedoConfirmBody
        pending={pending}
        policy={policy}
        confirmation={confirmation}
        metaParts={metaParts}
        quote={undefined}
        busy={busy}
        t={t}
        run={run}
        cancel={cancel}
        inlineMeta={false}
      />
    </div>,
    document.body,
  )
}

/**
 * Operation surface in `conversation.input.dock`.
 *
 * Renders confirmation in an anchored popover right beside the clicked trigger
 * button (falling back to the sticky input dock with a one-line target quote if
 * no trigger anchor is connected), while keeping the running placeholder,
 * post-retraction composer recovery, and status/error feedback anchored to the
 * composer dock.
 */
export function RedoOperationPanel({
  t, inputActions, useInput, operations, run, cancel, adopt, discard, dismiss,
}: RedoPanelProps) {
  const state = useSyncExternalStore(operations.subscribe, operations.snapshot)
  const composerBusy = useInput((input: { readonly draft: string; readonly attachmentIds: readonly unknown[] }) =>
    input.draft.trim() !== '' || input.attachmentIds.length > 0)
  const panel = useRef<HTMLDivElement>(null)
  const adoptedFor = useRef<RecoveryContent | undefined>(undefined)
  const { pending, busy, evidence, feedback, recovery } = state
  const [lostAnchorFor, setLostAnchorFor] = useState<PendingAction | undefined>(undefined)

  const anchor = pending?.anchor
  const usePopover = pending !== undefined
    && anchor !== undefined
    && anchor.isConnected
    && lostAnchorFor !== pending
  const handleAnchorLost = useCallback(() => {
    if (pending !== undefined) setLostAnchorFor(pending)
  }, [pending])

  // Focus the dock fallback confirmation without scrolling the transcript away
  // from the user message, so Escape cancels immediately.
  useEffect(() => {
    if (pending !== undefined && !usePopover) panel.current?.focus({ preventScroll: true })
  }, [pending, usePopover])

  // Auto-adopt once per recovery payload only when the composer was empty at
  // confirmation time and is still untouched.
  useEffect(() => {
    if (recovery === undefined) {
      adoptedFor.current = undefined
      return
    }
    if (!recovery.auto || composerBusy || adoptedFor.current === recovery) return
    adoptedFor.current = recovery
    adopt(inputActions, true)
  }, [recovery, composerBusy, adopt, inputActions])

  if (pending === undefined && recovery === undefined && feedback === undefined && !busy) return null

  const later = pending?.laterTurns
  const confirmation = pending === undefined
    ? undefined
    : pending.kind === 'retry'
      ? later === undefined
        ? t('confirm.retryUnknown')
        : later === 0 ? t('confirm.retryLatest') : t('confirm.retryText', { count: later })
      : later === undefined
        ? t('confirm.retractUnknown')
        : later === 0 ? t('confirm.retractLatest') : t('confirm.retractText', { count: later })
  const policy = pending === undefined ? undefined : resolveConfirmPolicy(pending, evidence)
  const title = pending?.kind === 'retry' ? t('confirm.retryTitle') : t('confirm.retractTitle')
  const metaParts = [
    pending !== undefined && pending.kind === 'retract' && !pending.composerEmpty
      ? t('confirm.retractReplace')
      : undefined,
  ].filter((part): part is string => part !== undefined)
  const quote = pending === undefined ? undefined : excerptText(pending.text, { images: pending.images }, t)

  const renderDockConfirm = pending !== undefined && policy !== undefined && !usePopover
  const showDock = renderDockConfirm || (pending === undefined && busy) || recovery !== undefined || feedback !== undefined

  return (
    <>
      {usePopover && policy !== undefined && confirmation !== undefined
        ? (
          <RedoConfirmPopover
            anchor={anchor}
            title={title}
            pending={pending}
            policy={policy}
            confirmation={confirmation}
            metaParts={metaParts}
            busy={busy}
            t={t}
            run={run}
            cancel={cancel}
            onAnchorLost={handleAnchorLost}
          />
        )
        : null}
      {showDock
        ? (
          <div
            ref={panel}
            className="dsh-redo-panel"
            role="group"
            aria-label={title}
            aria-busy={busy || undefined}
            tabIndex={-1}
            data-dsh-redo-panel=""
            data-dsh-redo-confirm={renderDockConfirm ? '' : undefined}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !renderDockConfirm) return
              event.stopPropagation()
              cancel()
            }}
          >
            {pending === undefined && busy
              ? (
                <p className="dsh-redo-panel-text" data-dsh-redo-busy="">
                  {t('panel.busy')}
                </p>
              )
              : null}
            {renderDockConfirm && confirmation !== undefined
              ? (
                <RedoConfirmBody
                  pending={pending}
                  policy={policy}
                  confirmation={confirmation}
                  metaParts={metaParts}
                  quote={quote}
                  busy={busy}
                  t={t}
                  run={run}
                  cancel={cancel}
                  inlineMeta
                />
              )
              : null}
            {recovery === undefined
              ? null
              : (
                <div className="dsh-redo-recovery">
                  <span className="dsh-redo-panel-text">{t('recovery.text')}</span>
                  <div className="dsh-redo-panel-actions">
                    <button type="button" className="dsh-redo-button dsh-redo-primary" onClick={() => adopt(inputActions, false)}>
                      {t('recovery.adopt')}
                    </button>
                    <button type="button" className="dsh-redo-button" onClick={discard}>
                      {t('recovery.discard')}
                    </button>
                  </div>
                </div>
              )}
            {feedback === undefined ? null : <RedoFeedbackView feedback={feedback} t={t} dismiss={dismiss} />}
          </div>
        )
        : null}
    </>
  )
}
