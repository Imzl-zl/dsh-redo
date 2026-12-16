/**
 * dsh-redo — browser composition root.
 *
 * Wires the browser half of dsh-redo onto a single plugin bundle compatible
 * with both DSH `0.3.0-rc.1` and `0.2.2-rc.5`:
 *
 * - **Capability-driven dual-slot action entry (`seat-arbitration.ts`)**:
 *   subscribes to `conversation.chat.user-actions` via the host's official
 *   `slots.inject` declaration lifecycle. On `0.3.0-rc.1` (slot declared),
 *   `RedoUserActions` renders native 28×28 icon buttons beside the official
 *   clock/copy icon and `RedoTurnTail` returns `null`. On `0.2.2-rc.5` (slot
 *   absent) or themes without that slot, `RedoTurnTail` automatically renders
 *   fallback action rows — zero version probing, zero duplicate buttons.
 * - **Unified sticky confirmation/recovery/feedback surface (`components.tsx`)**:
 *   `RedoOperationPanel` in `conversation.input.dock` owns the 7-mode
 *   confirmation policy (`confirm-policy.ts`), running placeholder, composer
 *   refill CAS, and localized Host refusals.
 * - **DOM row hiding (`visibility.ts`)**: `RedoVisibility` in
 *   `conversation.input.dock` hides rewound Turns and shadowed `/redo` cards
 *   via one shared discovery observer per conversation wrapper and one
 *   line-level observer per flow.
 *
 * @module dsh-redo/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls client service declarations and SlotMap merges.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'

import { parseRestoreSummary, restoreDetail, retryCommittedButNotSent } from '../protocol.ts'
import { draftFile } from './chat-targets.ts'
import { classifyCommandRun, commandRunText, type CommandRun, type CommandVerdict } from './command-run.ts'
import {
  RedoOperationPanel, RedoTurnTail, RedoUserActions,
  type DraftId, type InputActionsFace, type OperationFeed, type OperationMode,
  type RedoActionInjected, type RedoPanelInjected, type RedoTailInjected, type RestoreOutcome,
} from './components.tsx'
import { clientSessions, createSessionFeeds, type ClientBinding } from './feeds.ts'
import { queryIndexEvidence } from './index-evidence.ts'
import { currentBootInfo, evidenceReadPage, turnSpan, workspaceFilesOf, type WorkspaceFilesFace } from './index-source.ts'
import { countLaterTurns, turnFileChanges } from './intervals.ts'
import { en, zh, type RedoKey } from './locales.ts'
import {
  SessionOperations,
  type OperationFailure,
  type PendingAction,
  type RecoveryContent,
} from './operations.ts'
import { createSeatPresence, wireUserActionsSeat } from './seat-arbitration.ts'
import { CSS } from './styles.ts'
import { RedoVisibility, type RedoVisibilityInjected } from './visibility.ts'

export const inject = ['slots', 'sessions', 'conversation', 'uiConversation', 'locale', 'remote', 'remote.commands']

/** Dictionary namespace owned by this plugin. */
const NS = 'redo'

/** Title/summary shown in the Plugins page for this browser contribution. */
export const description = 'Copy, retract, or regenerate a sent user message in place'

/** Draft-staging half of the Conversation service (`ConversationController.createDrafts`). */
interface ConversationDraftsFace {
  createDrafts(
    sessionId: SessionId,
    files: readonly File[],
    uploadImages: boolean,
  ): readonly { readonly id: DraftId }[]
}

/** Narrow per-Session `SessionInput` facade reached through `sessions.scope(id)`. */
interface ConversationInputFace {
  readonly input: {
    for(actx: Context): {
      focus(): void
      readonly state: {
        getSnapshot(): {
          readonly draft: string
          readonly draftRev: number
          readonly phase: string
          readonly attachmentIds: readonly string[]
        }
      }
    }
  }
}

/** Command execution Remote face returning the full command handler outcome. */
interface RemoteCommandsFace {
  readonly commands: {
    execute(
      sessionId: SessionId,
      line: string,
      attachments: readonly never[],
    ): Promise<CommandRun>
  }
}

function conversationDrafts(ctx: Context): ConversationDraftsFace {
  return ctx.conversation as unknown as ConversationDraftsFace
}

function remoteCommands(ctx: Context): RemoteCommandsFace {
  return ctx.remote as unknown as RemoteCommandsFace
}

/**
 * Install the browser half of dsh-redo.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-redo: dictionaries')
  ctx.effect(() => {
    const id = 'dsh-redo-style'
    if (document.getElementById(id) !== null) return () => {}
    const style = document.createElement('style')
    style.id = id
    style.textContent = CSS
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'dsh-redo: styles')

  // Nested optional fiber for `remote.workspaceFiles`: lets C2 index reads work
  // when the Remote is present without blocking the plugin when absent.
  let evidenceFiles: WorkspaceFilesFace | undefined
  ctx.effect(() => {
    const fiber = ctx.inject(['remote.workspaceFiles'], (sub) => {
      evidenceFiles = workspaceFilesOf(sub)
      return () => { evidenceFiles = undefined }
    })
    return () => { fiber.dispose() }
  }, 'dsh-redo: workspace files (optional)')

  const feeds = createSessionFeeds(ctx)
  const operations = new Map<string, SessionOperations>()
  const operationFeeds = new Map<string, OperationFeed>()
  const evidenceQueries = new Map<string, AbortController>()

  ctx.effect(() => () => {
    for (const controller of evidenceQueries.values()) controller.abort()
    evidenceQueries.clear()
    operations.clear()
    operationFeeds.clear()
    feeds.dispose()
  }, 'dsh-redo: session watches')

  const operationsOf = (id: string): SessionOperations => {
    const existing = operations.get(id)
    if (existing !== undefined) return existing
    const created = new SessionOperations()
    operations.set(id, created)
    return created
  }

  const operationFeed = (id: string): OperationFeed => {
    const existing = operationFeeds.get(id)
    if (existing !== undefined) return existing
    const store = operationsOf(id)
    const feed: OperationFeed = { subscribe: store.subscribe, snapshot: store.getSnapshot }
    operationFeeds.set(id, feed)
    return feed
  }

  const executeRedo = async (
    target: SessionId,
    line: string,
  ): Promise<{ readonly verdict: CommandVerdict; readonly text: string | undefined }> => {
    const run = await remoteCommands(ctx).commands.execute(target, line, [])
    return { verdict: classifyCommandRun(run), text: commandRunText(run) }
  }

  const focusComposer = (id: string): void => {
    const sessions = clientSessions(ctx)
    if (typeof sessions.scope !== 'function') return
    const actx = sessions.scope(id as SessionId)
    if (actx === undefined) return
    const input = (actx.get('conversation') as ConversationInputFace | undefined)?.input?.for(actx)
    if (input === undefined) return
    input.focus()
  }

  const liveInput = (id: string): {
    readonly draft: string
    readonly draftRev: number
    readonly phase: string
    readonly attachmentIds: readonly string[]
  } | undefined => {
    const sessions = clientSessions(ctx)
    if (typeof sessions.scope !== 'function') return undefined
    const actx = sessions.scope(id as SessionId)
    if (actx === undefined) return undefined
    const input = (actx.get('conversation') as ConversationInputFace | undefined)?.input?.for(actx)
    if (input === undefined) return undefined
    const state = input.state.getSnapshot()
    return { draft: state.draft, draftRev: state.draftRev, phase: state.phase, attachmentIds: state.attachmentIds }
  }

  const rangeMoved = (id: string, action: PendingAction): boolean => {
    const events = feeds.windowEvents(id)
    return countLaterTurns(events, action.target) !== action.laterTurns
      || turnFileChanges(events, action.target) !== action.fileChanges
  }

  const commitFailure = (id: string, binding: ClientBinding, target: number): OperationFailure | undefined => {
    if (feeds.isSupersededSeq(id, target)) return { ok: false, code: 'superseded' }
    const next = feeds.currentBinding(id)
    if (next === undefined || next !== binding) return { ok: false, code: 'not-open' }
    if (next.session.getSnapshot().running) return { ok: false, code: 'running' }
    return undefined
  }

  const retractAction = async (
    id: string,
    binding: ClientBinding,
    action: PendingAction,
    restore: boolean,
  ): Promise<{ readonly ok: true; readonly files: readonly File[] } | OperationFailure> => {
    const before = commitFailure(id, binding, action.target)
    if (before !== undefined) return before
    const files: File[] = []
    for (const [index, image] of action.images.entries()) {
      const stored = await binding.session.readAttachment(image)
      if (!stored.ok) return { ok: false, code: 'attachment' }
      files.push(draftFile(stored.value.data, image, action.target, index))
    }
    const stale = commitFailure(id, binding, action.target)
    if (stale !== undefined) return stale
    if (rangeMoved(id, action)) return { ok: false, code: 'changed' }
    const { verdict } = await executeRedo(
      id as SessionId,
      restore ? `/redo ${String(action.target)} files` : `/redo ${String(action.target)}`,
    )
    if (!verdict.ok) return verdict
    return { ok: true, files }
  }

  const retryAction = async (
    id: string,
    binding: ClientBinding,
    action: PendingAction,
    restore: boolean,
  ): Promise<{ readonly ok: true } | OperationFailure> => {
    const before = commitFailure(id, binding, action.target)
    if (before !== undefined) return before
    if (rangeMoved(id, action)) return { ok: false, code: 'changed', committed: false }
    const { verdict, text } = await executeRedo(
      id as SessionId,
      `/redo ${String(action.target)} ${restore ? 'retry-files' : 'retry'}`,
    )
    if (verdict.ok) return { ok: true }
    if (retryCommittedButNotSent(text)) {
      return { ok: false, code: 'rejected', message: text, committed: true, files: [] }
    }
    return { ...verdict, committed: false }
  }

  const restoreFilesAction = async (id: string, target: number): Promise<RestoreOutcome> => {
    const binding = feeds.currentBinding(id)
    if (binding === undefined) return { ok: false, code: 'not-open' }
    if (binding.session.getSnapshot().running) return { ok: false, code: 'running' }
    if (feeds.isSupersededSeq(id, target)) return { ok: false, code: 'superseded' }
    const { verdict, text } = await executeRedo(id as SessionId, `/redo ${String(target)} restore`)
    if (!verdict.ok) return { ok: false, code: verdict.code, message: verdict.message }
    const counts = parseRestoreSummary(text)
    if (counts === undefined) return { ok: false, code: 'rejected', message: text }
    const detail = restoreDetail(text)
    return {
      ok: true,
      restored: counts.restored,
      removed: counts.removed,
      skipped: counts.skipped,
      ...detail === undefined ? {} : { detail },
    }
  }

  const recoveryFor = (action: PendingAction, binding: ClientBinding, files: readonly File[]): RecoveryContent => ({
    text: action.text,
    files,
    auto: action.composerEmpty && action.draftRev !== undefined,
    generation: binding,
    draftRev: action.draftRev,
    attachmentIds: action.attachmentIds,
  })

  const runOperation = async (id: string, mode: OperationMode): Promise<void> => {
    const store = operationsOf(id)
    const action = store.getSnapshot().pending
    if (action === undefined || !store.begin()) return
    evidenceQueries.get(id)?.abort()
    try {
      const binding = feeds.currentBinding(id)
      if (binding === undefined) {
        store.fail({ ok: false, code: 'not-open' })
        return
      }
      if (binding.session.getSnapshot().running) {
        store.fail({ ok: false, code: 'running' })
        return
      }
      if (feeds.isSupersededSeq(id, action.target)) {
        store.fail({ ok: false, code: 'superseded' })
        return
      }
      if (rangeMoved(id, action)) {
        const events = feeds.windowEvents(id)
        store.stale({
          ...action,
          laterTurns: countLaterTurns(events, action.target),
          fileChanges: turnFileChanges(events, action.target),
        })
        return
      }
      if (mode === 'restore') {
        const outcome = await restoreFilesAction(id, action.target)
        if (!outcome.ok) {
          store.fail(outcome)
          return
        }
        store.restored({ restored: outcome.restored, removed: outcome.removed, skipped: outcome.skipped }, outcome.detail)
        return
      }
      const restore = mode === 'retract-restore' || mode === 'retry-restore'
      if (mode === 'retract' || mode === 'retract-restore') {
        const result = await retractAction(id, binding, action, restore)
        if (!result.ok) {
          if (result.code === 'changed') {
            const events = feeds.windowEvents(id)
            store.stale({
              ...action,
              laterTurns: countLaterTurns(events, action.target),
              fileChanges: turnFileChanges(events, action.target),
            })
            return
          }
          store.fail(result)
          return
        }
        store.recover(recoveryFor(action, binding, result.files))
        return
      }
      const result = await retryAction(id, binding, action, restore)
      if (result.ok) return
      if (result.code === 'changed') {
        const events = feeds.windowEvents(id)
        store.stale({
          ...action,
          laterTurns: countLaterTurns(events, action.target),
          fileChanges: turnFileChanges(events, action.target),
        })
        return
      }
      if (result.committed === true) {
        store.recover(recoveryFor(action, binding, result.files ?? []))
      }
      store.fail(result)
    } catch (error: unknown) {
      store.fail({
        ok: false,
        code: 'rejected',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      store.end()
    }
  }

  const startEvidence = (id: string, action: PendingAction): void => {
    evidenceQueries.get(id)?.abort()
    const controller = new AbortController()
    evidenceQueries.set(id, controller)
    const span = turnSpan(feeds.windowEvents(id), action.target)
    const files = evidenceFiles
    const boot = currentBootInfo()
    const { readPage } = evidenceReadPage(files, id, boot)
    void queryIndexEvidence({
      sessionId: id,
      fromTurn: span?.fromTurn ?? action.target,
      throughTurn: span?.throughTurn ?? -1,
      readPage,
      signal: controller.signal,
    }).then((evidence) => {
      if (evidenceQueries.get(id) !== controller) return
      operationsOf(id).attachEvidence(action, span === undefined
        ? { state: 'unknown', candidates: 0, integrity: { kind: 'unknown', detail: 'the span is unknown' }, detail: 'this page cannot tell which turns the confirmation covers' }
        : evidence)
    }).catch((error: unknown) => {
      if (evidenceQueries.get(id) !== controller) return
      operationsOf(id).attachEvidence(action, {
        state: 'unknown',
        candidates: 0,
        integrity: { kind: 'unknown', detail: String(error) },
        detail: `the snapshot query failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    })
  }

  const openAction = (id: string, action: PendingAction, instant: boolean): void => {
    const store = operationsOf(id)
    const current = store.getSnapshot()
    if (current.busy || current.pending !== undefined) return
    if (!store.open(action)) return
    // Skip C2 RPC when the event window already proved zero tool activity or on instant retry.
    if (!instant && action.fileChanges !== 'none') startEvidence(id, action)
    if (instant) void runOperation(id, 'retry')
  }

  const adopt = (
    id: string,
    recovery: RecoveryContent,
    inputActions: InputActionsFace,
    automatic: boolean,
  ): void => {
    const store = operationsOf(id)
    const live = liveInput(id)
    if (live === undefined || feeds.currentBinding(id) !== recovery.generation) {
      store.fail({ ok: false, code: 'not-open' })
      return
    }
    if (live.phase !== 'plain') {
      store.fail({ ok: false, code: 'running' })
      return
    }
    if (automatic) {
      const unchanged = live.draftRev === recovery.draftRev
        && live.draft.trim() === ''
        && live.attachmentIds.length === 0
        && recovery.attachmentIds.length === 0
      if (!recovery.auto || !unchanged) return
    }
    try {
      focusComposer(id)
      inputActions.setDraft(recovery.text)
      const after = liveInput(id)
      if (after !== undefined && after.draft !== recovery.text) {
        store.fail({ ok: false, code: 'draft' })
        return
      }
      const drafts = recovery.files.length === 0
        ? recovery.draftIds ?? []
        : recovery.draftIds ?? conversationDrafts(ctx).createDrafts(id as SessionId, [...recovery.files], true).map(draft => draft.id)
      if (recovery.draftIds === undefined && drafts.length > 0) store.recordDrafts(drafts)
      if (drafts.length > 0 && !inputActions.addAttachments(drafts as readonly DraftId[])) {
        store.fail({ ok: false, code: 'attachment-busy' })
        return
      }
      store.settleRecovery()
    } catch (error: unknown) {
      store.fail({
        ok: false,
        code: 'attachment',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const cancelOperation = (sessionId: string): void => {
    evidenceQueries.get(sessionId)?.abort()
    operationsOf(sessionId).cancel()
  }

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'redo-visibility',
    inject: (sessionId: string): RedoVisibilityInjected => ({
      sessionId: sessionId as SessionId,
      subscribeSuperseded: feeds.rangeFeed(sessionId).subscribe,
      supersededRevision: feeds.rangeFeed(sessionId).revision,
      hiddenTurns: feeds.hiddenTurns(sessionId),
      shadowedCommandKeys: feeds.shadowedCommandKeys(sessionId),
    }),
  }, RedoVisibility))

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'redo-panel',
    locale: NS,
    inject: (sessionId: string): RedoPanelInjected => ({
      operations: operationFeed(sessionId),
      run: (mode) => runOperation(sessionId, mode),
      cancel: () => { cancelOperation(sessionId) },
      adopt: (inputActions, automatic) => {
        const recovery = operationsOf(sessionId).getSnapshot().recovery
        if (recovery !== undefined) adopt(sessionId, recovery, inputActions, automatic)
      },
      discard: () => { operationsOf(sessionId).settleRecovery() },
      dismiss: () => { operationsOf(sessionId).clearFeedback() },
    }),
  }, RedoOperationPanel))

  const actionFaceFor = (sessionId: string): RedoActionInjected => ({
    subscribeRunning: feeds.runningSource(sessionId).subscribe,
    isRunning: feeds.runningSource(sessionId).isRunning,
    operations: operationFeed(sessionId),
    openAction: (action, instant) => { openAction(sessionId, action, instant) },
    cancel: () => { cancelOperation(sessionId) },
    laterTurns: (target) => {
      if (feeds.currentBinding(sessionId) === undefined) return undefined
      return countLaterTurns(feeds.windowEvents(sessionId), target)
    },
    fileChanges: (target) => turnFileChanges(feeds.windowEvents(sessionId), target),
  })

  // Note: capability-driven dual-slot arbitration — see .agents/notes/implemented/2026-12-14-capability-slot-and-confirm-policy.md
  const seatPresence = createSeatPresence()
  wireUserActionsSeat(ctx.slots, seatPresence, {
    id: 'redo-user-actions',
    locale: NS,
    inject: actionFaceFor,
  }, RedoUserActions)

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'redo-actions',
    locale: NS,
    inject: (sessionId: string): RedoTailInjected => ({
      ...actionFaceFor(sessionId),
      seatPresence,
    }),
  }, RedoTurnTail))
}

export type {
  OperationFeed, OperationMode, RedoActionInjected, RedoKey, RedoPanelInjected, RedoTailInjected, RestoreOutcome,
}
export { RedoUserActions, RedoTurnTail, RedoOperationPanel, RedoVisibility }
