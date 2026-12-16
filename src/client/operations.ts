/**
 * One Session's unfinished redo action.
 *
 * A retraction is permanent, so the content it removes has to come back
 * somewhere that outlives the row it was clicked from — and a confirmation with
 * a file choice, a multi-line explanation and an error line cannot be squeezed
 * into the official 28px icon row. Both facts point at the same owner: a
 * Session-scoped record of the one action that is currently being decided or
 * carried out, read by the action seats and rendered by the composer-dock
 * panel.
 *
 * **This is not a second session ledger.** It holds only an unfinished
 * operation: the durable facts (which message, which turns, which files) are
 * still read from the Session's own event window, and the record disappears
 * when the operation is adopted or abandoned. Nothing here is persisted, timed
 * out, or replayed; a reload simply loses the unfinished hand-off, exactly like
 * any other in-flight UI state.
 *
 * One owner per Session: {@link SessionOperations.begin} refuses a second
 * destructive action while the first is running, so a double click cannot start
 * two retractions or overwrite the recovery content of the first.
 *
 * @module dsh-redo/client/operations
 */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

import type { RestoreCounts } from '../protocol.ts'
import type { FileChangeEvidence } from './intervals.ts'
import type { IndexEvidence } from './index-evidence.ts'

/** What one destructive choice would lose, captured when the user opened it. */
export interface PendingAction {
  /** Which of the two actions the user asked for. */
  readonly kind: 'retry' | 'retract'
  /** Durable id of the message whose seat was clicked. */
  readonly messageId: string
  /** Session seq of that message. */
  readonly target: number
  /** The message text a retraction hands back or a retry re-sends. */
  readonly text: string
  /** Stored images the message carried, in display order. */
  readonly images: readonly ImageAttachmentRef[]
  /** Turns after the message still on the surface, or undefined when unknown. */
  readonly laterTurns: number | undefined
  /** What the window could say about files in the span. */
  readonly fileChanges: FileChangeEvidence
  /** Whether the composer held nothing when the confirmation opened. */
  readonly composerEmpty: boolean
  /**
   * The composer's draft revision when the confirmation opened.
   *
   * Part of the adoption CAS: a draft is only overwritten automatically if it is
   * still the exact draft the user confirmed over. An edit that is later cleared
   * — or a submission — moves the revision, and moving it withdraws the
   * automatic overwrite for good rather than re-earning it when the field looks
   * empty again.
   */
  readonly draftRev: number | undefined
  /** Attachment ids the composer held when the confirmation opened. */
  readonly attachmentIds: readonly string[]
  /** Trigger button element that opened this confirmation, for anchored popover placement. */
  readonly anchor?: HTMLElement | undefined
}

/**
 * Content a permanent action took out of the log and must hand back.
 *
 * `auto` records the composer state at confirmation time: only a composer that
 * was empty then, and is still the same untouched draft now, may be refilled
 * without asking. A draft that already existed — or one typed while the
 * operation ran — is the user's, and gets an explicit "adopt the recovered
 * content" choice instead.
 */
export interface RecoveryContent {
  /** Message text to put back. */
  readonly text: string
  /** Images read before the permanent action, ready to be staged as drafts. */
  readonly files: readonly File[]
  /** The composer was empty and untouched when the user confirmed this operation. */
  readonly auto: boolean
  /**
   * The Session generation the content was read from.
   *
   * Adopting into a different generation would write one Session's text into
   * another's composer, so a re-materialized Session keeps the payload and asks
   * again.
   */
  readonly generation: object
  /** The draft revision the confirmation was opened over. */
  readonly draftRev: number | undefined
  /** Attachment ids the composer held at confirmation time. */
  readonly attachmentIds: readonly string[]
  /**
   * Draft ids this payload already created, in image order.
   *
   * Creating them once is what keeps a retried adoption from uploading the same
   * bytes twice and leaving the first set of drafts without an owner.
   */
  readonly draftIds?: readonly string[]
}

/** Why an action did not complete. */
export type OperationFailureCode =
  | 'not-open'
  | 'rejected'
  | 'command'
  | 'attachment'
  | 'superseded'
  | 'running'
  /** The span the user confirmed is no longer the span that would be lost. */
  | 'changed'
  /** The composer refused the restored attachments; the content is kept. */
  | 'attachment-busy'
  /** The composer did not take the restored text; the content is kept. */
  | 'draft'

/** One failed action, with the Host's own reason when it gave one. */
export interface OperationFailure {
  readonly ok: false
  readonly code: OperationFailureCode
  /** Host-provided text, rendered instead of the dictionary entry. */
  readonly message?: string
  /** Content read before a permanent step, when the step already ran. */
  readonly files?: readonly File[]
  /**
   * Whether the message has already left the log when this failure was raised.
   *
   * The recovery payload hangs off this fact and nothing else: inferring it from
   * "an image was read" or "a file list arrived" is how a pure-text retraction
   * lost its content and how an image read failure claimed a retraction that
   * never happened.
   */
  readonly committed?: boolean
}

/** The one line the panel shows after an action. */
export type OperationFeedback =
  | { readonly tone: 'error'; readonly failure: OperationFailure; readonly messageId?: string }
  | { readonly tone: 'status'; readonly counts: RestoreCounts; readonly detail?: string; readonly messageId?: string }

/** Everything the panel renders for one Session. */
export interface OperationSnapshot {
  /** The confirmation currently open, if any. */
  readonly pending: PendingAction | undefined
  /** A destructive action is being carried out. */
  readonly busy: boolean
  /** Durable id of the message whose action is currently running, if any. */
  readonly activeMessageId?: string | undefined
  /** The last outcome, cleared when a new action starts. */
  readonly feedback: OperationFeedback | undefined
  /** Content that may need an explicit "adopt" choice. */
  readonly recovery: RecoveryContent | undefined
  /**
   * What the page could read about this span's snapshot index.
   *
   * Published as it arrives: the confirmation opens before the query answers, so
   * the panel renders without it first and then adds the evidence line. It is
   * cleared whenever a new confirmation opens, because it describes one span.
   */
  readonly evidence?: IndexEvidence | undefined
}

/** The empty state, shared so every Session starts from one immutable value. */
const IDLE: OperationSnapshot = {
  pending: undefined,
  busy: false,
  feedback: undefined,
  recovery: undefined,
}

/**
 * The one unfinished action of one Session.
 *
 * Mutations publish a fresh snapshot rather than mutating the held object, so
 * `useSyncExternalStore` can compare identity and a render never observes a
 * half-applied update.
 */
export class SessionOperations {
  private state: OperationSnapshot = IDLE
  private readonly listeners = new Set<() => void>()

  /** @returns the current immutable snapshot. */
  getSnapshot = (): OperationSnapshot => this.state

  /**
   * Subscribe to snapshot changes.
   * @param listener - called after every mutation.
   * @returns the unsubscribe function.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Open one confirmation, if the Session is free to take one.
   *
   * Refused while recovered content is still unhandled: opening a new choice
   * would silently drop the content the last permanent action took out of the
   * log, and the user would have no way back to it. The panel's own
   * "adopt / discard" buttons are the only exits from that state.
   *
   * @param action - the durable facts captured from the row.
   * @returns true when the confirmation is now the Session's pending action.
   */
  open(action: PendingAction): boolean {
    if (this.state.busy || this.state.pending !== undefined) return false
    if (this.state.recovery !== undefined) return false
    // The evidence describes the span the previous confirmation covered; a new
    // confirmation starts from "not asked yet" and fills it in when it answers.
    this.publish({ pending: action, busy: false, feedback: undefined, recovery: undefined, evidence: undefined })
    return true
  }

  /**
   * Publish the snapshot evidence for the confirmation that is open now.
   *
   * A late answer for a confirmation the user already replaced is dropped: the
   * evidence describes one span, and showing it beside a different span would be
   * a claim about the wrong Turns.
   *
   * @param action - the confirmation this answer belongs to.
   * @param evidence - what the page could read.
   */
  attachEvidence(action: PendingAction, evidence: IndexEvidence): void {
    if (this.state.pending !== action) return
    this.publish({ ...this.state, evidence })
  }

  /** Close the confirmation without doing anything. */
  cancel(): void {
    // Evidence describes the span the closed confirmation covered; keeping it in
    // the snapshot would let a later reader show it beside a different span.
    this.publish({ ...this.state, pending: undefined, evidence: undefined })
  }

  /**
   * Claim the Session for one action and close its confirmation.
   *
   * The claim happens before the first asynchronous step, so a second click
   * cannot interleave a retraction or replace the recovery payload of the first.
   * @returns false when another action already owns the Session.
   */
  begin(): boolean {
    if (this.state.busy) return false
    const activeMessageId = this.state.pending?.messageId
    this.publish({
      ...this.state,
      pending: undefined,
      busy: true,
      activeMessageId,
      feedback: undefined,
    })
    return true
  }

  /** Release the Session once the action settled, whatever the outcome. */
  end(): void {
    this.publish({ ...this.state, busy: false, activeMessageId: undefined })
  }

  /**
   * Record a failure and close the confirmation.
   *
   * All failures surface in the unified sticky `conversation.input.dock` panel
   * (`RedoOperationPanel`) so the explanation remains visible whether or not
   * the clicked Turn is still on screen.
   *
   * @param failure - the failed branch to show.
   */
  fail(failure: OperationFailure): void {
    const messageId = failure.committed === true ? undefined : this.state.activeMessageId
    this.publish({
      pending: undefined,
      busy: this.state.busy,
      activeMessageId: this.state.activeMessageId,
      feedback: { tone: 'error', failure, ...messageId === undefined ? {} : { messageId } },
      recovery: this.state.recovery,
    })
  }

  /**
   * Keep the confirmation open with the refreshed span, and say it moved.
   * @param action - the same choice, re-read from the current window.
   */
  stale(action: PendingAction): void {
    this.publish({
      pending: action,
      busy: this.state.busy,
      activeMessageId: this.state.activeMessageId,
      feedback: { tone: 'error', failure: { ok: false, code: 'changed' }, messageId: action.messageId },
      recovery: this.state.recovery,
    })
  }

  /**
   * Replace the confirmation with content that has to come back.
   * @param recovery - text and files read before the permanent step.
   */
  recover(recovery: RecoveryContent): void {
    this.publish({
      pending: undefined,
      busy: this.state.busy,
      activeMessageId: this.state.activeMessageId,
      feedback: undefined,
      recovery,
    })
  }

  /**
   * Record the composer drafts this payload created, so a retried adoption
   * re-adds the same ids instead of uploading the bytes again.
   * @param draftIds - ids `createDrafts` minted for this payload's images.
   */
  recordDrafts(draftIds: readonly string[]): void {
    const recovery = this.state.recovery
    if (recovery === undefined) return
    this.publish({ ...this.state, recovery: { ...recovery, draftIds } })
  }

  /** Drop the recovery payload after it was adopted or explicitly discarded. */
  settleRecovery(): void {
    this.publish({ ...this.state, recovery: undefined, feedback: undefined })
  }

  /**
   * Show a finished restore's counts and the detail the Host appended.
   * @param counts - what the restore did.
   * @param detail - the trailing explanation, when the Host gave one.
   */
  restored(counts: RestoreCounts, detail?: string): void {
    const messageId = this.state.activeMessageId
    this.publish({
      pending: undefined,
      busy: this.state.busy,
      activeMessageId: this.state.activeMessageId,
      feedback: {
        tone: 'status',
        counts,
        ...detail === undefined ? {} : { detail },
        ...messageId === undefined ? {} : { messageId },
      },
      recovery: this.state.recovery,
    })
  }

  /**
   * Drop the last outcome, e.g. when the panel takes the line away.
   */
  clearFeedback(): void {
    this.publish({ ...this.state, feedback: undefined })
  }

  private publish(next: OperationSnapshot): void {
    this.state = next
    for (const listener of [...this.listeners]) listener()
  }
}
