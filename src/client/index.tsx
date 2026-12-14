/**
 * dsh-redo — browser half.
 *
 * Adds two actions to every completed Turn — `重新生成` and `撤回` — through
 * `conversation.chat.turnTail`, the one per-Turn feature seat both supported
 * hosts publish. The official user row keeps its bubble, clock, copy button,
 * hover reveal, `user.before` chain and any other plugin's user actions: this
 * plugin appends a Turn-tail row instead of replacing a user cell.
 *
 * A Turn can be opened by a human message, by a goal round (no human message),
 * or by a notice wake, and a human can steer a running Turn with a second
 * message. The seat therefore never guesses: it reads this Turn's **user**
 * Chat nodes from the published Chat location index — `steering`, `context` and
 * `turn-trigger` nodes are excluded there by the host's own classification —
 * and renders one action row per durable human message. Zero targets render
 * nothing; several are all listed, never collapsed to "the last one". The
 * `owner.seq` of the Turn tail is the tail's closing seq — with a settled
 * answer it is that assistant message's seq, otherwise the tail node's — and is
 * never this Turn's user-message seq, so it is never used as a retraction target.
 *
 * `撤回` is an immediate, permanent retraction the Host performs: a click runs
 * `/redo <seq>`, the Host writes the surface replacement and settles the
 * command, and only after that does this component hand the message's text and
 * images back to the composer as a draft. Nothing is armed locally, so a
 * retraction the Host refused can never leave the composer holding content for a
 * message that is still in the conversation.
 *
 * The log is append-only, so a retraction shadows an interval instead of
 * deleting it. Which Turns that interval reached into is read back from the
 * Session's own event window (`deriveHiddenTurns`), and hiding those Turns is
 * the one thing this plugin still has to do in the DOM: the answer, tool cards,
 * process rows and usage lines are official cells this plugin cannot touch.
 * That coordination therefore cannot live in the Turn-tail seat — it unmounts
 * with the very Turn a retraction removes. It lives in a per-Session coordinator
 * on `conversation.input.dock`, the full-width block seat above the composer
 * card that both hosts publish, and it reuses the one per-flow observer the
 * plugin already keeps.
 *
 * Images ride the composer as drafts: stored bytes are read back through
 * `readAttachment`, wrapped as a `File`, and staged with `createDrafts`. Files
 * cannot ride this path — a prompt file part is a receipt from a fresh upload
 * and the client has no RPC that reads an existing file attachment back — so a
 * message carrying one keeps its actions disabled instead of silently dropping
 * content.
 *
 * @module dsh-redo/client
 */

import {
  useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore,
} from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionEventSource, SessionEventWindow, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
// Type-only: pulls the client Session service (`ctx.sessions`) and the SlotMap merge.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls `ctx.conversation`, `ctx.uiConversation`, and the `chat` target merge.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { classifyCommandRun, commandRunText, type CommandRun, type CommandVerdict } from './command-run.ts'
import { hideCommandCard } from './command-cards.ts'
import {
  countLaterTurns, covers, deriveHiddenTurns, deriveIntervals, turnFileChanges,
  type FileChangeEvidence, type SupersededInterval, type SurfaceEventLike,
} from './intervals.ts'
import { parseRestoreSummary, restoreDetail, retryCommittedButNotSent, type RestoreCounts } from '../protocol.ts'
import { queryIndexEvidence, type IndexEvidence } from './index-evidence.ts'
import { currentBootInfo, evidenceReadPage, turnSpan, workspaceFilesOf, type WorkspaceFilesFace } from './index-source.ts'
import { en, zh, type RedoKey } from './locales.ts'
import {
  SessionOperations,
  type OperationFailure,
  type OperationFeedback,
  type OperationSnapshot,
  type PendingAction,
  type RecoveryContent,
} from './operations.ts'

export const inject = ['slots', 'sessions', 'conversation', 'uiConversation', 'locale', 'remote', 'remote.commands']

/** Dictionary namespace owned by this plugin. */
const NS = 'redo'

/** Title/summary shown in the Plugins page for this browser contribution. */
export const description = 'Copy, retract, or regenerate a sent user message in place'

/** Outcome of one redo action. */
type RedoResult = { readonly ok: true } | OperationFailure

/** The failing branch of {@link RedoResult}. */
type RedoFailure = Extract<RedoResult, { readonly ok: false }>

/** Image media types the prompt channel accepts. */
type ImageMediaType = ImageAttachmentRef['mediaType']

/**
 * Bytes read back from the attachment store.
 *
 * `draftFile` copies this view into a fresh `ArrayBuffer` before constructing a
 * `File`, so any `Uint8Array` (whether `ArrayBuffer`-backed or the wider
 * `ArrayBufferLike` signature published by 0.2.2-rc.5) crosses the same boundary.
 */
type StoredBytes = Uint8Array

/** Full props of one completed Turn's tail seat. */
type RedoTailProps = PropsRuntime<'conversation.chat.turnTail'>
  & InjectFace<RedoTailInjected>
  & PropsLocale<'redo'>

/** Full props of the input-dock confirmation panel. */
type RedoPanelProps = PropsRuntime<'conversation.input.dock'>
  & InjectFace<RedoPanelInjected>
  & PropsLocale<'redo'>

/** One composer draft id, derived from the published input actions. */
type DraftId = Parameters<RedoTailProps['inputActions']['addAttachments']>[0][number]

/** The published input actions, as the adoption path consumes them. */
type InputActionsFace = RedoTailProps['inputActions']

/** A file restore either reports its counts or says why nothing happened. */
export type RestoreOutcome = ({ readonly ok: true } & RestoreCounts & { readonly detail?: string }) | RedoFailure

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
 * Business face injected into one completed Turn's tail seat.
 *
 * The target messages come from the Chat location index the seat reads through
 * its standard `useChat` hook, so the inject face carries only Session-scoped
 * readers and verbs. Each target captures its own durable facts and opens a
 * Session-level confirmation; carrying it out belongs to the input-dock panel,
 * which outlives the Turn a retraction removes.
 */
export interface RedoTailInjected {
  /**
   * Count the Turns a retraction of `target` would remove, read from the
   * Session's own event window. Turns, not user bubbles: a goal round is a Turn
   * that leaves the transcript too, and it renders no message of this plugin's.
   * `undefined` when the count cannot be read, which the UI treats as unknown
   * rather than as zero.
   * @param target - session seq of the message being retracted.
   * @returns later Turn count, or undefined when unknown.
   */
  laterTurns: (target: number) => number | undefined
  /**
   * What the window can say about files in the span a retraction removes.
   *
   * Read from the Session's own event window (see `turnFileChanges`), which is
   * the only read that costs no round-trip and appends no event: asking the Host
   * would put a visible command card in the transcript for a question the user
   * never asked.
   *
   * The answer is evidence, not a boolean. A recorded change is `'changed'`; a
   * span that provably ran no tool is `'none'`; anything else is `'unknown'`,
   * because the shipped recorder's absence proves nothing now that its git probe
   * gives up after three seconds. An unknown keeps the confirmation and the
   * restore entry instead of silently defaulting to "no files".
   *
   * @param target - session seq of the message about to be retracted.
   * @returns the file-change evidence for the span.
   */
  fileChanges: (target: number) => FileChangeEvidence
  /**
   * Observe whether this Session is generating. Redo stays unavailable while
   * it is: a retraction mid-turn would rewrite the turn in flight, and stopping
   * the running answer is the user's own decision.
   */
  subscribeRunning: (listener: () => void) => () => void
  /** @returns whether this Session is generating right now. */
  isRunning: () => boolean
  /** The Session's one unfinished action, shared with the dock panel. */
  operations: OperationFeed
  /**
   * Open one confirmation directly beneath this Turn's action row.
   *
   * `instant` skips the confirmation for the one provably safe case — a retry
   * of the newest message whose span ran no tool — and starts it at once.
   *
   * @param action - the durable facts captured from this row.
   * @param instant - run immediately instead of showing the confirmation.
   */
  openAction: (action: PendingAction, instant: boolean) => void
  /** Carry out the open confirmation in the named mode. */
  run: (mode: OperationMode) => Promise<void>
  /** Close the open confirmation without acting. */
  cancel: () => void
  /** Take an in-place outcome line away without starting another action. */
  dismiss: () => void
}

/**
 * Business face injected into the input-dock recovery/fallback panel.
 *
 * The confirmation itself expands in place inside `conversation.chat.turnTail`
 * right below the clicked buttons so the user never has to cross the whole
 * viewport on a long transcript. The input dock stays mounted after a
 * retraction removes that Turn from the flow, so it owns recovered composer
 * content (`recovery`) and any post-commit or unanchored feedback.
 */
export interface RedoPanelInjected {
  /** The Session's one unfinished action. */
  operations: OperationFeed
  /** Carry out the open confirmation in the named mode. */
  run: (mode: OperationMode) => Promise<void>
  /** Close the confirmation without acting. */
  cancel: () => void
  /**
   * Put recovered text and images back into the composer.
   *
   * Focus comes first, then the draft, then the attachments — the composer's
   * `focus()` restores the caret it last held, so focusing after the refill
   * would drag the caret back to the start.
   *
   * @param inputActions - the live composer actions of the mounted panel.
   * @param automatic - the panel's own adoption (true) or an explicit click
   *   (false). Only the automatic one is limited to the composer the user
   *   confirmed over; a click deliberately replaces what is there now.
   */
  adopt: (inputActions: InputActionsFace, automatic: boolean) => void
  /** Drop the recovered content the user explicitly abandoned. */
  discard: () => void
  /** Take the last outcome line away without starting another action. */
  dismiss: () => void
}

/** The destructive modes the confirmation offers. */
export type OperationMode = 'retract' | 'retract-restore' | 'retry' | 'retry-restore' | 'restore'

/**
 * Shadowed intervals per Session, each Session's table read off its own event
 * window (see {@link deriveIntervals}). A row uses it to decide it is gone.
 */
const RANGES = new Map<string, readonly SupersededInterval[]>()

/**
 * Turns a retraction reached into, per Session (see `deriveHiddenTurns`). A row
 * that renders this plugin's own cell hides its own Turn; this table is what
 * takes the Turns off the screen that render no such cell.
 */
const HIDDEN_TURNS = new Map<string, readonly number[]>()

/**
 * Sessions that already reported an unassembled Conversation, so one broken
 * window warns once instead of on every row and every mutation pass.
 */
const ASSEMBLY_WARNED = new Set<string>()

/** One observer and candidate index per flow, shared by every mark pass. */
interface FlowMarks {
  readonly sources: Record<'turn' | 'command', Map<() => readonly (number | string)[], number>>
  readonly items: Set<Element>
  readonly marked: Set<Element>
  readonly observer: MutationObserver
  readonly refresh: (added?: readonly Element[]) => void
}
// Note: .agents/notes/implemented/2026-12-10-performance-without-semantic-loss.md
const TURN_MARKS = new WeakMap<Element, FlowMarks>()
const FLOW_ITEMS = '[data-chat-turn], [data-chat-node-key]'
const FLOW_SLOT = '[data-slot="conversation.chat.flow"]'
/** The conversation wrapper that names the Session a flow belongs to. */
const CONVERSATION_SESSION = '[data-conversation-session]'

/**
 * Flows one Session's marks currently hold, per Session.
 *
 * `claims` counts the coordinators that asked for them, keyed by an opaque
 * per-mount token rather than by a number: a cleanup that runs twice (React can
 * replay an effect) must not release somebody else's claim, and a table refresh
 * must never count as a new claim.
 *
 * `registered` records, **per flow**, which claims installed readers on it. That
 * pairing is what makes a release exact: each claim removes only the reader
 * identities it added. Without it, a coordinator unmounting released the readers
 * of whichever mount happened to be there first, and a re-render with new reader
 * identities only refreshed the old ones — so a new reader was never observed at
 * all. It records DOM elements the plugin has claimed, not conversation facts;
 * nothing here is replayed or persisted.
 */
const MARKED_FLOWS = new Map<string, { claims: Set<object>, registered: Map<Element, Set<object>> }>()

/** The two readers one Session publishes for the mark observer. */
interface SessionReaders {
  /** Turn numbers a retraction reached into. */
  readonly hiddenTurns: () => readonly number[]
  /** `data-chat-node-key` suffixes of retracted command cards. */
  readonly shadowedCommandKeys: () => readonly string[]
}

/** What the visibility coordinator's seat is given. */
interface RedoVisibilityInjected {
  /** Session whose flows the coordinator reconciles. */
  readonly sessionId: SessionId
  /** Observe this Session's shadowed intervals and hidden Turns. */
  readonly subscribeSuperseded: (listener: () => void) => () => void
  /** @returns the table revision, the `useSyncExternalStore` snapshot. */
  readonly supersededRevision: () => number
  /** @returns the Turn numbers to hide, ascending. */
  readonly hiddenTurns: () => readonly number[]
  /** @returns the command-card key suffixes to hide. */
  readonly shadowedCommandKeys: () => readonly string[]
}

/** Full props of the visibility seat. */
type RedoVisibilityProps = InjectFace<RedoVisibilityInjected>

/**
 * Re-read one already-claimed flow against its current readers.
 * @param flow - the flow element this plugin holds marks on.
 */
function refreshMark(flow: Element): void {
  TURN_MARKS.get(flow)?.refresh()
}

/**
 * Retain a visibility reader. Shared readers are counted, and different readers
 * contribute a union: releasing one cell cannot undo a surviving cell's marks.
 * The initial index costs one flow query; mutations only inspect added subtrees.
 */
function markTurn(flow: Element, kind: 'turn' | 'command', read: () => readonly (number | string)[]): void {
  let state = TURN_MARKS.get(flow)
  if (state === undefined) {
    const sources: FlowMarks['sources'] = { turn: new Map(), command: new Map() }
    const items = new Set<Element>()
    const marked = new Set<Element>()
    let turns = new Set<string>()
    let commands = new Set<string>()
    const releaseMark = (item: Element): void => {
      if (!marked.delete(item)) return
      const currentFlow = item.closest(FLOW_SLOT)
      // A moved row may already be claimed by its destination's observer. The
      // old flow releases only its own claim, never the destination's mark.
      if (currentFlow !== null && currentFlow !== flow && TURN_MARKS.get(currentFlow)?.marked.has(item)) return
      item.removeAttribute('data-dsh-redo-hidden')
    }
    const same = (left: Set<string>, right: Set<string>) =>
      left.size === right.size && [...left].every(key => right.has(key))
    const refresh = (added: readonly Element[] = []) => {
      const nextTurns = new Set<string>()
      const nextCommands = new Set<string>()
      for (const get of sources.turn.keys()) {
        for (const turn of get()) {
          const key = String(turn)
          if (/^\d+$/u.test(key)) nextTurns.add(key)
        }
      }
      for (const get of sources.command.keys()) {
        for (const key of get()) nextCommands.add(String(key))
      }
      const changed = !same(turns, nextTurns) || !same(commands, nextCommands)
      turns = nextTurns
      commands = nextCommands
      for (const item of changed ? items : added) {
        if (item.closest(FLOW_SLOT) !== flow) {
          items.delete(item)
          releaseMark(item)
          continue
        }
        const nodeKey = item.getAttribute('data-chat-node-key')
        const hide = turns.has(item.getAttribute('data-chat-turn') ?? '')
          || (nodeKey !== null && [...commands].some(key => nodeKey.endsWith(key)))
        if (hide && !marked.has(item)) {
          item.setAttribute('data-dsh-redo-hidden', '')
          marked.add(item)
        } else if (!hide) releaseMark(item)
      }
    }
    const candidates = (node: Element): Element[] => [
      ...node.matches(FLOW_ITEMS) ? [node] : [],
      ...node.querySelectorAll(FLOW_ITEMS),
    ].filter(item => item.closest(FLOW_SLOT) === flow)
    const observer = new MutationObserver(records => {
      const added: Element[] = []
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue
          // Detached candidates no longer have a flow ancestor. Release their
          // marks as well, so removed pages are not retained by the shared index.
          for (const item of items) {
            if (item !== node && !node.contains(item)) continue
            items.delete(item)
            releaseMark(item)
          }
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          for (const item of candidates(node)) {
            items.add(item)
            added.push(item)
          }
        }
      }
      // Even a text-only command result can change its live verdict without a
      // revision. Unchanged tables visit only new candidates, never the flow.
      refresh(added)
    })
    for (const item of flow.querySelectorAll(FLOW_ITEMS)) {
      if (item.closest(FLOW_SLOT) === flow) items.add(item)
    }
    state = { sources, items, marked, observer, refresh }
    TURN_MARKS.set(flow, state)
    observer.observe(flow, { childList: true, subtree: true })
  }
  const readers = state.sources[kind]
  readers.set(read, (readers.get(read) ?? 0) + 1)
  state.refresh()
}

/** Release one reader's claim; disconnect and clear marks after the last cell. */
function unmarkTurn(flow: Element, kind: 'turn' | 'command', read: () => readonly (number | string)[]): void {
  const state = TURN_MARKS.get(flow)
  if (state === undefined) return
  const readers = state.sources[kind]
  const held = readers.get(read) ?? 0
  if (held > 1) readers.set(read, held - 1)
  else readers.delete(read)
  state.refresh()
  if (state.sources.turn.size !== 0 || state.sources.command.size !== 0) return
  state.observer.disconnect()
  TURN_MARKS.delete(flow)
}

/** One Session's live binding generation, as the row caches need to see it. */
interface BindingWatch {
  /** The binding published right now, or undefined while nothing retains it. */
  readonly current: () => ClientBinding | undefined
  /** Observe a generation change: a release, or a fresh re-materialization. */
  readonly subscribe: (listener: () => void) => () => void
}

/** One Session's shadowed-set feed, identity-stable so every row shares it. */
interface RangeFeed {
  /** Subscribe to shadowed-set changes. */
  readonly subscribe: (listener: () => void) => () => void
  /** @returns the feed revision, a safe `useSyncExternalStore` snapshot. */
  readonly revision: () => number
}

/**
 * Whether a seq was removed from the conversation by a retraction.
 * @param sessionId - owning Session.
 * @param seq - message seq to test.
 * @returns true when the message is no longer part of the active context.
 */
function isSupersededSeq(sessionId: string, seq: number): boolean {
  const intervals = RANGES.get(sessionId)
  return intervals !== undefined && covers(intervals, seq)
}

/**
 * One durable human message this Turn's tail can act on.
 *
 * Built from the Chat location index: the host decides which `user/message`
 * events are direct human input (`kind: 'user'`) and which are steering,
 * injected context or a turn trigger, so this plugin never re-derives that
 * classification from layout or text. The seq is what `/redo` names; the
 * content is what a retraction hands back to the composer.
 */
interface RedoTarget {
  /** Durable identity of the human message. */
  readonly messageId: string
  /** Session seq of its `user/message` event. */
  readonly seq: number
  /** The message's durable content blocks, in order. */
  readonly content: readonly unknown[]
}

/**
 * Collect one Turn's direct human messages, in Chat order.
 *
 * `locations.getTurn` is the host's own Turn index, so an ordinary message, a
 * goal round (no human node), a notice wake (a context node), a steering message
 * and a retry placeholder are already told apart before this plugin looks. A
 * node without a durable id or seq is a synthetic projection and is skipped;
 * a hidden node is shadowed by an earlier retraction and is not a target.
 *
 * @param snapshot - the published Chat snapshot.
 * @param turn - Turn number of the tail being rendered.
 * @returns the durable human messages, in render order.
 */
function turnTargets(snapshot: ChatSnapshot, turn: number): readonly RedoTarget[] {
  const targets: RedoTarget[] = []
  for (const key of snapshot.locations.getTurn(turn)) {
    const node = snapshot.nodes.get(key) as ChatNode | undefined
    if (node === undefined || node.kind !== 'user' || node.visibility === 'hidden') continue
    const data = node.data
    if (typeof data.messageId !== 'string' || !Number.isInteger(data.seq) || !Array.isArray(data.content)) continue
    targets.push({ messageId: data.messageId, seq: data.seq, content: data.content })
  }
  return targets
}

/**
 * Whether two target lists describe the same messages.
 *
 * `useChat` returns a fresh array from {@link turnTargets}, and a selector that
 * always looks new would re-render every publication of an unrelated row. The
 * message id, seq and content identity are the whole value here.
 *
 * @param left - previous targets.
 * @param right - next targets.
 * @returns true when nothing the seat renders has changed.
 */
function sameTargets(left: readonly RedoTarget[], right: readonly RedoTarget[]): boolean {
  return left.length === right.length && left.every((target, index) => {
    const other = right[index]
    return other !== undefined
      && target.messageId === other.messageId
      && target.seq === other.seq
      && target.content === other.content
  })
}

/** What one durable message offers to the redo actions. */
interface RedoLayout {
  /** Joined text of every text block, used to refill the composer. */
  readonly text: string
  /** Stored images in original order, each re-sendable by reading its bytes. */
  readonly images: readonly ImageAttachmentRef[]
  /** A file block is present: its receipt cannot be reused, so refuse instead of dropping it. */
  readonly blockedByFile: boolean
  /** An unknown block is present: refusing beats silently losing content. */
  readonly blockedByOther: boolean
}

/**
 * Split durable content into the parts a redo can carry.
 * @param content - the message's durable content blocks.
 * @returns composer text, stored images, and refusal flags.
 */
function redoLayout(content: readonly unknown[]): RedoLayout {
  const texts: string[] = []
  const images: ImageAttachmentRef[] = []
  let blockedByFile = false
  let blockedByOther = false
  for (const block of content) {
    const candidate = block as { type?: string; text?: string; attachment?: ImageAttachmentRef }
    if (candidate.type === 'text' && typeof candidate.text === 'string') texts.push(candidate.text)
    else if (candidate.type === 'image' && candidate.attachment !== undefined) images.push(candidate.attachment)
    else if (candidate.type === 'file') blockedByFile = true
    else blockedByOther = true
  }
  return { text: texts.join(''), images, blockedByFile, blockedByOther }
}

/** File-name extension for one accepted image media type. */
function extensionOf(mediaType: ImageMediaType): string {
  if (mediaType === 'image/jpeg') return 'jpg'
  return mediaType.slice('image/'.length)
}

/**
 * Rebuild one stored image as a browser `File`.
 *
 * The composer and the prompt channel both take browser files rather than
 * stored references, so a redo has to hand the bytes back in that shape. The
 * name is the stored one when there is one, because that is what the user saw.
 * The view is copied into a fresh `ArrayBuffer` first: `File` must own its
 * bytes, not alias a buffer the host may reuse.
 *
 * @param bytes - the stored image's bytes.
 * @param attachment - the reference they came from.
 * @param target - message seq being redone, used to name an unnamed image.
 * @param index - position within the message, used for the same name.
 * @returns the file to stage or send.
 */
function draftFile(
  bytes: StoredBytes,
  attachment: ImageAttachmentRef,
  target: number,
  index: number,
): File {
  // `readAttachment` hands back a view into storage-owned bytes. Copy it into a
  // fresh ArrayBuffer before constructing the File: the host may reuse or detach
  // that buffer, and `File` must own the exact bytes the composer will send.
  const owned = new Uint8Array(bytes.byteLength)
  owned.set(bytes)
  return new File(
    [owned],
    attachment.name ?? `redo-${String(target)}-${String(index)}.${extensionOf(attachment.mediaType)}`,
    { type: attachment.mediaType },
  )
}

/**
 * Sync one claim's marks onto the flows its conversation wrapper renders.
 *
 * The flow element carries no Session identity of its own, but the conversation
 * wrapper every flow sits in does (`ConversationContent` stamps
 * `data-conversation-session`), so the search starts at that wrapper — never at
 * the document: a coordinator inside this conversation must not walk the whole
 * page for flows it cannot own.
 *
 * Marking is reference-counted by reader identity inside `markTurn`, so this is
 * written as a reconcile per claim: a flow this claim already registered only
 * gets refreshed, and one it has not gets this claim's readers installed. That is
 * what keeps two coordinators (or a re-render with new reader identities) correct
 * without a second ledger.
 *
 * @param sessionId - Session whose flows are reconciled.
 * @param readers - the two readers this claim publishes.
 * @param token - this claim's identity, paired with each flow it registers on.
 * @param root - the conversation wrapper to search.
 */
function syncSessionMarks(sessionId: string, readers: SessionReaders, token: object, root: Element): void {
  const state = MARKED_FLOWS.get(sessionId) ?? { claims: new Set<object>(), registered: new Map<Element, Set<object>>() }
  MARKED_FLOWS.set(sessionId, state)
  const rendered = new Set<Element>()
  for (const flow of root.querySelectorAll(FLOW_SLOT)) {
    const owner = flow.closest(CONVERSATION_SESSION)
    if (owner?.getAttribute('data-conversation-session') === sessionId) rendered.add(flow)
  }
  // Flows this claim no longer renders: release only what it installed.
  for (const [flow, tokens] of state.registered) {
    if (rendered.has(flow)) continue
    if (!tokens.delete(token)) continue
    unmarkTurn(flow, 'turn', readers.hiddenTurns)
    unmarkTurn(flow, 'command', readers.shadowedCommandKeys)
    if (tokens.size === 0) state.registered.delete(flow)
  }
  for (const flow of rendered) {
    const tokens = state.registered.get(flow) ?? new Set<object>()
    if (tokens.has(token)) {
      refreshMark(flow)
      continue
    }
    markTurn(flow, 'turn', readers.hiddenTurns)
    markTurn(flow, 'command', readers.shadowedCommandKeys)
    tokens.add(token)
    state.registered.set(flow, tokens)
  }
}

/** One conversation wrapper's flow discovery, shared by every coordinator in it. */
interface Discovery {
  readonly observer: MutationObserver
  readonly claims: Map<object, () => void>
}

/**
 * Discovery observers, one per conversation wrapper.
 *
 * A coordinator that mounted its own observer made the count grow with every
 * re-render (the effect depended on the table revision), and each of them reacted
 * to the same mutations. One observer per wrapper, retained for as long as any
 * claim is alive, is the same coverage with a bounded number of observers.
 */
const DISCOVERIES = new WeakMap<Element, Discovery>()

/**
 * The discovery entry for one conversation wrapper, created on first use.
 * @param root - the wrapper that names the Session.
 * @returns the shared entry, with its observer already watching for flows.
 */
function discoveryFor(root: Element): Discovery {
  const existing = DISCOVERIES.get(root)
  if (existing !== undefined) return existing
  const claims = new Map<object, () => void>()
  const observer = new MutationObserver((records) => {
    let flowsChanged = false
    for (const record of records) {
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof Element)) continue
        if (node.matches(FLOW_SLOT) || node.querySelector(FLOW_SLOT) !== null) {
          flowsChanged = true
          break
        }
      }
      if (flowsChanged) break
    }
    if (!flowsChanged) return
    // Only flow-shaped additions and removals get here; each live claim then
    // re-reads the flows inside this wrapper, which is incremental by construction.
    for (const sync of [...claims.values()]) sync()
  })
  observer.observe(root, { childList: true, subtree: true })
  const discovery: Discovery = { observer, claims }
  DISCOVERIES.set(root, discovery)
  return discovery
}

/**
 * Stop watching one wrapper once its last claim released.
 * @param root - the wrapper the claim was discovered in.
 * @param discovery - the entry the claim registered with.
 */
function releaseDiscovery(root: Element, discovery: Discovery): void {
  if (discovery.claims.size > 0) return
  discovery.observer.disconnect()
  if (DISCOVERIES.get(root) === discovery) DISCOVERIES.delete(root)
}

/** One mounted coordinator's ownership of its Session's marks. */
interface MarksClaim {
  /** Reconcile the flows against the current readers. */
  sync(): void
  /** Register this claim for flow discovery in its conversation wrapper. */
  readonly discovery: Discovery
  /** The conversation wrapper this claim reconciles. */
  readonly root: Element
  /** Release this coordinator's claim; the last one takes the marks down. */
  release(): void
}

/**
 * Claim a Session's marks for one coordinator instance.
 *
 * The token makes the release idempotent: a cleanup that React replays after the
 * mount effect ran again cannot decrement a claim it no longer owns, and it
 * cannot release the marks of a surviving coordinator. Each flow this claim
 * registered on is released with **this claim's** readers, which is what keeps
 * two mounts (or a reader swap) from unpicking each other.
 *
 * @param sessionId - Session the coordinator belongs to.
 * @param readers - the readers this claim reconciles with.
 * @param root - the conversation wrapper this coordinator lives in.
 * @returns the claim, which owns both the retention and its release.
 */
function retainSessionMarks(sessionId: string, readers: SessionReaders, root: Element): MarksClaim {
  const state = MARKED_FLOWS.get(sessionId) ?? { claims: new Set<object>(), registered: new Map<Element, Set<object>>() }
  const token = {}
  state.claims.add(token)
  MARKED_FLOWS.set(sessionId, state)
  const discovery = discoveryFor(root)
  const sync = (): void => { syncSessionMarks(sessionId, readers, token, root) }
  discovery.claims.set(token, sync)
  return {
    sync,
    discovery,
    root,
    release: () => {
      if (!state.claims.delete(token)) return
      discovery.claims.delete(token)
      for (const [flow, tokens] of state.registered) {
        if (!tokens.delete(token)) continue
        unmarkTurn(flow, 'turn', readers.hiddenTurns)
        unmarkTurn(flow, 'command', readers.shadowedCommandKeys)
        if (tokens.size === 0) state.registered.delete(flow)
      }
      releaseDiscovery(root, discovery)
      if (state.claims.size === 0) MARKED_FLOWS.delete(sessionId)
    },
  }
}

/**
 * Keep a Session's retracted Turns and command cards off the screen.
 *
 * This is the one piece of UI this plugin still performs in the DOM. The answer,
 * the tool cards, the process rows and the usage lines of a retracted Turn are
 * official cells, so nothing this plugin renders can hide them; and the Turn
 * tail the actions live in unmounts with exactly the Turn a retraction removes,
 * which is the case that needs hiding most (retract your first message and no
 * action seat is left anywhere).
 *
 * `conversation.input.dock` is the seat used instead: the session-scoped
 * full-width list slot above the composer card, as long-lived as the composer.
 * The component renders nothing. It re-reads the Session's own tables whenever
 * they change and hands them to the per-flow mark observer the plugin already
 * keeps — one observer per flow, no second observer, no client-side ledger of
 * what was retracted.
 *
 * @param props - the Session's injected readers.
 * @returns nothing; this component exists for its effects.
 */
function RedoVisibility({ sessionId, subscribeSuperseded, supersededRevision, hiddenTurns, shadowedCommandKeys }: RedoVisibilityProps) {
  // The revision is what says "this Session's tables changed"; `hiddenTurns` and
  // `shadowedCommandKeys` are identity-stable readers over them.
  const revision = useSyncExternalStore(subscribeSuperseded, supersededRevision)
  const readers = useMemo<SessionReaders>(
    () => ({ hiddenTurns, shadowedCommandKeys }),
    [hiddenTurns, shadowedCommandKeys],
  )
  const marker = useRef<HTMLSpanElement>(null)
  const claim = useRef<MarksClaim | undefined>(undefined)

  // Ownership is exact and revision-independent: one claim per mount, released by
  // this mount's cleanup. A table revision refreshes marks; it is not a new
  // coordinator and must not add a claim (that leak kept the last mark alive after
  // every row left), and it must not re-subscribe a discovery observer either —
  // every claim of one conversation wrapper shares that observer.
  useLayoutEffect(() => {
    const element = marker.current
    const root = element === null ? null : element.closest(CONVERSATION_SESSION)
    // A dock outside a conversation wrapper cannot own flows; claiming one would
    // mean searching a page this Session does not render.
    if (root === null) return
    const owned = retainSessionMarks(sessionId, readers, root)
    claim.current = owned
    owned.sync()
    return () => {
      claim.current = undefined
      owned.release()
    }
  }, [sessionId, readers])

  // Table changes republish the same marks without touching ownership.
  useLayoutEffect(() => {
    claim.current?.sync()
  }, [sessionId, readers, revision])

  // A hidden marker gives the coordinator a place in the input dock, which is
  // how it finds the conversation wrapper without a document-wide scan.
  return <span ref={marker} hidden aria-hidden="true" />
}

/**
 * One completed Turn's two actions for each direct human message.
 *
 * The seat is the Turn tail, not a user row: the host renders one for every
 * completed Turn — including a failed, interrupted or unanswered one — and the
 * official user bubble keeps its clock, copy button, hover reveal, `user.before`
 * chain and any other plugin's actions. A Turn can contain one human message, a
 * goal round with none, or a human message plus later steering; the Chat
 * location index classifies those nodes, so this component lists exactly the
 * direct human messages and never guesses "the last one". The tail's own
 * `owner.seq` is the tail-closing seq (a settled assistant message's seq when
 * one exists, otherwise the tail node's), never a human message's seq, and is
 * never a target.
 *
 * @param props - the Turn location plus the Session-scoped redo face.
 * @returns one compact row per direct human message, or nothing.
 */
function RedoTurnTail({
  turn, t, laterTurns, fileChanges, subscribeRunning, isRunning, operations, openAction,
  run, cancel, dismiss, useInput, useChat,
}: RedoTailProps) {
  // Only the fields that matter here: the published input state carries much
  // more, and depending on the whole shape would break on an upstream addition.
  // `draftRev` is captured because it is the identity of the draft the user is
  // confirming over: an edit that is later cleared must not re-earn the
  // automatic overwrite the confirmation was granted on.
  const composer = useInput((state: {
    readonly draft: string
    readonly draftRev: number
    readonly attachmentIds: readonly DraftId[]
    readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
  }) => ({
    empty: state.draft.trim() === '' && state.attachmentIds.length === 0,
    draftRev: state.draftRev,
    attachmentIds: state.attachmentIds,
    plain: state.phase === 'plain',
  }))
  const running = useSyncExternalStore(subscribeRunning, isRunning)
  const operation = useSyncExternalStore(operations.subscribe, operations.snapshot)
  // The host classifies direct input, steering, injected context and turn
  // triggers before this hook reads anything; a goal Turn has no direct input at
  // all and therefore renders no row.
  const targets = useChat(snapshot => turnTargets(snapshot, turn.turn), sameTargets)

  // One destructive action owns the Session at a time: while a confirmation is
  // open, an action is running, or recovered content is still unhandled, no
  // button starts a second one. The last of those is what keeps a new click from
  // silently dropping content the previous retraction took out of the log.
  const blocked = running || operation.busy || operation.pending !== undefined
    || operation.recovery !== undefined
  const rows = targets.map((target) => {
    const layout = redoLayout(target.content)
    // Images are carried over by reading their bytes back; files are not, and an
    // unknown block is content this plugin cannot reproduce.
    const editable = !layout.blockedByFile && !layout.blockedByOther
    const actionable = editable && (layout.text.trim() !== '' || layout.images.length > 0)
    return {
      target,
      layout,
      canAct: actionable && !blocked,
      expanded: operation.pending?.messageId === target.messageId,
    }
  })
  // A Turn with no durable human message (a goal round, a notice wake) has
  // nothing to retract or regenerate; rendering nothing is the honest answer.
  if (rows.length === 0) return null

  /** Capture one message's durable facts and open its confirmation. */
  const open = (row: (typeof rows)[number], kind: 'retry' | 'retract', instant: boolean): void => {
    if (!row.canAct) return
    openAction({
      kind,
      messageId: row.target.messageId,
      target: row.target.seq,
      text: row.layout.text,
      images: row.layout.images,
      laterTurns: laterTurns(row.target.seq),
      fileChanges: fileChanges(row.target.seq),
      composerEmpty: composer.empty,
      // The draft identity only counts when the composer is actually idle: a
      // composer mid-submission is not a composer this plugin may overwrite.
      draftRev: composer.plain ? composer.draftRev : undefined,
      attachmentIds: composer.attachmentIds,
    }, instant)
  }

  return (
    <div className="dsh-redo-tail" data-dsh-redo-tail={turn.turn}>
      {rows.map((row, index) => {
        const id = row.target.messageId
        const retryTitle = running
          ? t('action.running')
          : blocked ? t('action.busy') : row.canAct ? t('action.retryHint') : t('action.unsupported')
        const retractTitle = running
          ? t('action.running')
          : blocked ? t('action.busy') : row.canAct ? t('action.retractHint') : t('action.unsupported')
        const rowPending = operation.pending?.messageId === id ? operation.pending : undefined
        const rowBusy = operation.busy && (rowPending !== undefined || operation.activeMessageId === id)
        const rowFeedback = operation.feedback?.messageId === id ? operation.feedback : undefined
        return (
          <div
            key={id}
            className="dsh-redo-tail-entry"
            data-dsh-redo-target={id}
          >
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
                  aria-expanded={row.expanded || undefined}
                  title={retryTitle}
                  disabled={!row.canAct}
                  aria-disabled={row.canAct ? undefined : true}
                  data-unavailable={row.canAct ? undefined : true}
                  data-busy={operation.busy ? true : undefined}
                  data-action-ongoing={operation.busy ? true : undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    // The one-click path needs proof that the span cannot have
                    // changed a file: a missing `workspace/changes` card is not
                    // that proof now that its git probe gives up after three
                    // seconds.
                    open(row, 'retry', laterTurns(row.target.seq) === 0 && fileChanges(row.target.seq) === 'none')
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6V6h-3.4"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>{t('action.retry')}</span>
                </button>
                <button
                  type="button"
                  className="dsh-redo-action"
                  aria-label={t('action.retract')}
                  aria-expanded={row.expanded || undefined}
                  title={retractTitle}
                  disabled={!row.canAct}
                  aria-disabled={row.canAct ? undefined : true}
                  data-unavailable={row.canAct ? undefined : true}
                  data-busy={operation.busy ? true : undefined}
                  data-action-ongoing={operation.busy ? true : undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    open(row, 'retract', false)
                  }}
                >
                  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M6.4 3.5 3.1 6.8l3.3 3.3M3.1 6.8h6.3a3.3 3.3 0 0 1 3.3 3.3v1.6"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>{t('action.retract')}</span>
                </button>
              </span>
            </div>
            <RedoInlinePanel
              t={t}
              pending={rowPending}
              busy={rowBusy}
              evidence={rowPending === undefined ? undefined : operation.evidence}
              feedback={rowFeedback}
              run={run}
              cancel={cancel}
              dismiss={dismiss}
            />
          </div>
        )
      })}
    </div>
  )
}

/** Longest stored message text quoted back in the confirmation before it is cut. */
const EXCERPT_LIMIT = 120

/**
 * Readable one-line preview of a message's content.
 * @param text - joined text blocks of the message.
 * @param layout - the same message's carried parts, for the image-only case.
 * @param t - locale seat.
 * @returns the quoted text, shortened without splitting words.
 */
function excerptText(
  text: string,
  layout: Pick<RedoLayout, 'images'>,
  t: RedoTailProps['t'],
): string {
  const flat = text.trim().replaceAll(/\s+/gu, ' ')
  if (flat === '') return layout.images.length === 0 ? t('action.unsupported') : t('panel.images', { count: layout.images.length })
  return flat.length <= EXCERPT_LIMIT ? flat : `${flat.slice(0, EXCERPT_LIMIT - 1)}…`
}

/** Translate one operation failure into user-facing text. */
function formatFailure(failure: OperationFailure, t: RedoTailProps['t']): string {
  if (failure.code === 'not-open') return t('error.notOpen')
  if (failure.code === 'command') return t('error.command')
  if (failure.code === 'attachment') return t('error.attachment')
  if (failure.code === 'attachment-busy') return t('error.attachmentBusy')
  if (failure.code === 'superseded') return t('error.superseded')
  if (failure.code === 'running') return t('error.running')
  if (failure.code === 'changed') return t('error.changed')
  if (failure.code === 'draft') return t('error.draft')
  return failure.message === undefined || failure.message === '' ? t('error.rejected') : failure.message
}

/** One dismissible status or error line shared by the inline card and the dock. */
function RedoFeedbackView({
  feedback, t, dismiss,
}: {
  readonly feedback: OperationFeedback
  readonly t: RedoTailProps['t']
  readonly dismiss: () => void
}) {
  if (feedback.tone === 'error') {
    return (
      <div className="dsh-redo-panel-error" role="alert">
        <span className="dsh-redo-panel-status-text">{formatFailure(feedback.failure, t)}</span>
        {/* An explicit close, not a timer: a line that disappears on its own
            takes away the only explanation the user has. */}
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

/**
 * In-place confirmation and non-destructive outcome card inside `turnTail`.
 *
 * Rendered directly beneath the message's action buttons so confirming or
 * cancelling an earlier Turn never forces the pointer or eyes down to the
 * bottom of the viewport. Because the message itself sits directly above this
 * card, no repeated message quote is needed.
 */
function RedoInlinePanel({
  t, pending, busy, evidence, feedback, run, cancel, dismiss,
}: {
  readonly t: RedoTailProps['t']
  readonly pending: PendingAction | undefined
  readonly busy: boolean
  readonly evidence: IndexEvidence | undefined
  readonly feedback: OperationFeedback | undefined
  readonly run: (mode: OperationMode) => Promise<void>
  readonly cancel: () => void
  readonly dismiss: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)

  // Focus the disclosure in place so Escape closes it immediately without
  // scrolling the transcript away from the Turn the user clicked.
  useEffect(() => {
    if (pending !== undefined) panel.current?.focus({ preventScroll: true })
  }, [pending])

  if (pending === undefined && feedback === undefined && !busy) return null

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
  const fileChoice = pending?.fileChanges ?? 'none'
  const title = pending?.kind === 'retry' ? t('confirm.retryTitle') : t('confirm.retractTitle')
  const fileNote = pending === undefined
    ? undefined
    : evidence?.state === 'available'
      ? t('confirm.snapshots', { count: evidence.candidates })
      : evidence?.state === 'partial'
        ? t('confirm.snapshotsPartial')
        : fileChoice === 'none'
          ? undefined
          : evidence?.state === 'unknown'
            ? t('confirm.snapshotsUnknown')
            : fileChoice === 'changed' ? t('restore.files') : t('restore.maybe')
  const metaParts = [
    fileNote,
    pending !== undefined && pending.kind === 'retract' && !pending.composerEmpty
      ? t('confirm.retractReplace')
      : undefined,
  ].filter((part): part is string => part !== undefined)
  const hasFileActions = fileChoice !== 'none'
  const compactRow = pending !== undefined && !hasFileActions

  return (
    <div
      ref={panel}
      className="dsh-redo-panel dsh-redo-panel-here"
      role="group"
      aria-label={title}
      aria-busy={busy || undefined}
      tabIndex={-1}
      data-dsh-redo-panel=""
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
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
      {pending === undefined
        ? null
        : (
          <div className={compactRow ? 'dsh-redo-panel-inline' : 'dsh-redo-panel-stack'}>
            <div className="dsh-redo-panel-head">
              <span className="dsh-redo-panel-text">{confirmation}</span>
              {metaParts.length === 0
                ? null
                : (
                  <span className="dsh-redo-panel-meta">
                    {metaParts.map((part, index) => (
                      <span key={part} className="dsh-redo-panel-note">
                        {index === 0 ? '· ' : ' · '}
                        {part}
                      </span>
                    ))}
                  </span>
                )}
            </div>
            <div className="dsh-redo-panel-actions">
              {hasFileActions
                ? (
                  <>
                    <button
                      type="button"
                      className="dsh-redo-button dsh-redo-danger"
                      disabled={busy}
                      onClick={() => { void run(pending.kind === 'retry' ? 'retry-restore' : 'retract-restore') }}
                    >
                      {pending.kind === 'retry' ? t('confirm.retryAndRestore') : t('confirm.retractAndRestore')}
                    </button>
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
                      className="dsh-redo-button dsh-redo-subtle"
                      disabled={busy}
                      onClick={() => { void run('restore') }}
                    >
                      {t('restore.onlyFiles')}
                    </button>
                  </>
                )
                : (
                  <button
                    type="button"
                    className={`dsh-redo-button ${pending.kind === 'retract' ? 'dsh-redo-danger' : 'dsh-redo-primary'}`}
                    disabled={busy}
                    onClick={() => { void run(pending.kind === 'retry' ? 'retry' : 'retract') }}
                  >
                    {pending.kind === 'retry' ? t('confirm.retry') : t('confirm.retract')}
                  </button>
                )}
              <button type="button" className="dsh-redo-button dsh-redo-cancel" onClick={cancel}>
                {t('confirm.cancel')}
              </button>
            </div>
          </div>
        )}
      {feedback === undefined ? null : <RedoFeedbackView feedback={feedback} t={t} dismiss={dismiss} />}
    </div>
  )
}

/**
 * The composer-side recovery and fallback surface in `conversation.input.dock`.
 *
 * Confirmations open in place inside the clicked Turn's `turnTail` so users do
 * not move across the screen; once a retraction removes that Turn from the
 * transcript, this dock stays mounted above the composer to auto-adopt or offer
 * the recovered text/images and to show any post-commit or unanchored feedback.
 *
 * @param props - the Session's operation feed plus the adoption verbs.
 * @returns the recovery payload or unanchored status/error line, or nothing.
 */
function RedoOperationPanel({
  t, inputActions, useInput, operations, adopt, discard, dismiss,
}: RedoPanelProps) {
  const state = useSyncExternalStore(operations.subscribe, operations.snapshot)
  const composerBusy = useInput((input: { readonly draft: string; readonly attachmentIds: readonly unknown[] }) =>
    input.draft.trim() !== '' || input.attachmentIds.length > 0)
  const adoptedFor = useRef<RecoveryContent | undefined>(undefined)
  const { pending, busy, activeMessageId, feedback, recovery } = state

  // Adopt exactly once per recovery payload, and only when the composer was
  // empty at confirmation time and is still empty. A draft typed meanwhile is
  // the user's; it gets the explicit choice instead of being overwritten.
  useEffect(() => {
    if (recovery === undefined) {
      adoptedFor.current = undefined
      return
    }
    if (!recovery.auto || composerBusy || adoptedFor.current === recovery) return
    adoptedFor.current = recovery
    adopt(inputActions, true)
  }, [recovery, composerBusy, adopt, inputActions])

  const dockBusy = busy && pending === undefined && activeMessageId === undefined
  const dockFeedback = feedback !== undefined && feedback.messageId === undefined ? feedback : undefined
  if (recovery === undefined && dockFeedback === undefined && !dockBusy) return null

  return (
    <div
      className="dsh-redo-panel"
      role="group"
      aria-label={t('confirm.retractTitle')}
      aria-busy={dockBusy || undefined}
      tabIndex={-1}
      data-dsh-redo-panel=""
    >
      {dockBusy
        ? (
          <p className="dsh-redo-panel-text" data-dsh-redo-busy="">
            {t('panel.busy')}
          </p>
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
      {dockFeedback === undefined ? null : <RedoFeedbackView feedback={dockFeedback} t={t} dismiss={dismiss} />}
    </div>
  )
}

/**
 * Plugin-owned stylesheet.
 *
 * Only the Turn-tail action rows, the input-dock panel and the hide marker are
 * styled: the bubble, the official row and the clock belong to the host, so
 * nothing here re-creates them.
 */
const CSS = `
[data-dsh-redo-hidden] { display: none !important; }
.dsh-redo-tail { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-redo-tail-entry { display: flex; flex-direction: column; min-width: 0; }
.dsh-redo-tail-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsh-redo-tail-quote {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px;
}
.dsh-redo-tail-index {
  display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px;
  margin-right: 4px; padding: 0 4px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dsh-redo-tail-actions { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 4px; }
.dsh-redo-action {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: calc(24px + var(--dsh-content-font-delta, 0px)); padding: 0 7px;
  border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
  font: inherit; font-size: 12px; line-height: 1; white-space: nowrap;
  transition: background .1s ease, color .1s ease;
}
.dsh-redo-action svg {
  width: calc(13px + var(--dsh-content-font-delta, 0px));
  height: calc(13px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.dsh-redo-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.dsh-redo-action[data-unavailable] { cursor: not-allowed; opacity: .4; }
.dsh-redo-action[data-unavailable]:hover { color: var(--dsw-alias-label-tertiary); background: transparent; }
.dsh-redo-action[data-busy] { opacity: .55; cursor: progress; }
.dsh-redo-panel {
  display: block; box-sizing: border-box;
  width: calc(100% - var(--dsh-composer-side-clearance, 0px) * 2);
  max-width: var(--dsh-composer-card-max-width, 100%);
  margin: 0 auto 6px; padding: 9px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, var(--dsw-radius-md));
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 18px; outline: none;
}
.dsh-redo-panel-here { width: 100%; max-width: 100%; margin: 6px 0 0; }
.dsh-redo-panel:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-state-focus-primary, var(--dsw-alias-interactive-bg-hover)); }
.dsh-redo-panel-stack { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsh-redo-panel-inline {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px 12px; min-width: 0;
}
.dsh-redo-panel-head {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; min-width: 0;
}
.dsh-redo-panel-text { margin: 0; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsh-redo-panel-meta { color: var(--dsw-alias-label-tertiary); min-width: 0; }
.dsh-redo-panel-note { overflow-wrap: anywhere; }
.dsh-redo-panel-quote {
  margin: 0; padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary); min-width: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dsh-redo-panel-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dsh-redo-panel-inline .dsh-redo-panel-actions { flex: none; }
.dsh-redo-panel-stack .dsh-redo-cancel { margin-left: auto; }
.dsh-redo-recovery {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px 12px; min-width: 0;
}
.dsh-redo-button {
  height: 26px; padding: 0 10px; border-radius: var(--dsw-radius-md); cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; white-space: nowrap;
  transition: background .1s ease, border-color .1s ease, color .1s ease;
}
.dsh-redo-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3); }
.dsh-redo-button:disabled { opacity: .45; cursor: not-allowed; }
.dsh-redo-primary { border-color: transparent; background: var(--dsw-alias-interactive-bg-hover); }
.dsh-redo-subtle { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-redo-subtle:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-redo-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-redo-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent);
}
.dsh-redo-link {
  flex: none; padding: 2px 6px; border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; white-space: nowrap;
}
.dsh-redo-link:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-redo-link:disabled { opacity: .45; cursor: not-allowed; }
.dsh-redo-panel-error, .dsh-redo-panel-result {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0;
}
.dsh-redo-panel-stack + .dsh-redo-panel-error,
.dsh-redo-panel-inline + .dsh-redo-panel-error,
.dsh-redo-recovery + .dsh-redo-panel-error,
.dsh-redo-panel-stack + .dsh-redo-panel-result,
.dsh-redo-panel-inline + .dsh-redo-panel-result,
.dsh-redo-recovery + .dsh-redo-panel-result { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2)); }
.dsh-redo-panel-error { color: var(--dsw-alias-state-error-primary); }
.dsh-redo-panel-result { color: var(--dsw-alias-label-secondary); }
.dsh-redo-panel-status-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.dsh-redo-panel-result .dsh-redo-panel-text { margin: 0; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.dsh-redo-panel-detail { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); }
`

/**
 * The client Session service face this plugin uses.
 *
 * The host `@deepseek-ai/dsh-session` types merge a `sessions` Context key of
 * their own (the host SessionStore), and a browser program that pulls host
 * vocabulary in transitively ends up holding both merges. The runtime object is
 * the Session controller's client service, whose `binding()` this face names.
 */
interface ClientSessionsFace {
  binding(id: SessionId): ClientBinding | undefined
  /**
   * Observe one Session's retention.
   *
   * The controller drops a Session — and with it its event window and its
   * running-state store — the moment the last view releases it, and mints a new
   * one when a view comes back. This is the Host's own publication of that
   * lifetime, so it is the one place that learns a cached subscription died with
   * its generation.
   */
  retainInfo(id: SessionId): {
    readonly getSnapshot: () => unknown
    readonly subscribe: (listener: () => void) => () => void
  }
  /**
   * Borrow the live Agent scope of one retained Session.
   *
   * The scope is the address every Session-scoped service resolves through, and
   * it is the only way to reach the composer's own `SessionInput`.
   */
  scope(id: SessionId): Context | undefined
}

/** One live Session binding: its running-state store and its loaded event window. */
type ClientBinding = {
  readonly session: SessionFace
  /** Loaded event window: where a retraction's shadowed interval is durable. */
  readonly eventSource: SessionEventSource
}

/**
 * Read that face off the root context.
 * @param ctx - client root context.
 * @returns the client Session service.
 */
function clientSessions(ctx: Context): ClientSessionsFace {
  return ctx.sessions as unknown as ClientSessionsFace
}

/**
 * The draft-staging half of the Conversation service.
 *
 * `createDrafts` lives on the exported `ConversationController`, not on the
 * `IConversation` face `ctx.conversation` publishes, so the narrow shape this
 * plugin needs is named here instead of widening an upstream type.
 */
interface ConversationDraftsFace {
  createDrafts(
    sessionId: SessionId,
    files: readonly File[],
    uploadImages: boolean,
  ): readonly { readonly id: DraftId }[]
}

/**
 * The per-Session input facade, as far as a refill needs it.
 *
 * `SessionInput` is published by `SessionInputResolver.for(scope)`, reachable
 * through the Session-scoped `conversation` service — the same route the
 * shipped queue dock takes to the same object. Only the two members a refill
 * uses are named here, so a wider upstream facade cannot leak into this plugin's
 * call sites: `focus` and the live state the adoption check reads.
 */
interface ConversationInputFace {
  readonly input: {
    for(actx: Context): {
      focus(): void
      /**
       * The live composer state.
       *
       * Read at the moment of writing, not from a render: a draft typed while a
       * retraction ran is exactly the case an adoption must refuse to overwrite,
       * and a render-time snapshot cannot see it.
       */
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

/**
 * Read that face off the root context.
 * @param ctx - client root context.
 * @returns the draft staging service.
 */
function conversationDrafts(ctx: Context): ConversationDraftsFace {
  return ctx.conversation as unknown as ConversationDraftsFace
}

/**
 * The Remote slice that answers with the handler's outcome.
 *
 * `Session.command()` resolves to `{ matched }` and drops the handler result, so
 * a refused `/redo` (an open Turn, a target that already left the context) is
 * indistinguishable from a written retraction there. The composer's own path
 * (`ui-commands`) calls this Remote directly for exactly that reason.
 */
interface RemoteCommandsFace {
  readonly commands: {
    execute(
      sessionId: SessionId,
      line: string,
      attachments: readonly never[],
    ): Promise<CommandRun>
  }
}

/**
 * Read that face off the root context.
 * @param ctx - client root context.
 * @returns the command Remote.
 */
function remoteCommands(ctx: Context): RemoteCommandsFace {
  return ctx.remote as unknown as RemoteCommandsFace
}

/**
 * Install the user-message redo actions.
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

  // The evidence feature needs `remote.workspaceFiles`, and cordis requires the
  // **full path** of a nested Remote member to be injected before it may be read
  // (`cannot get property "remote.workspaceFiles" without inject`). Declaring it in
  // this plugin's own `inject` list would be fatal in the other direction: an
  // inject entry has no optional form, so a composition without that Remote would
  // keep the whole client — buttons, panel, hiding — pending forever. A nested
  // fiber is the optional dependency: it runs when the Remote exists, is disposed
  // with the plugin, and without it the feature answers `unknown` instead.
  let evidenceFiles: WorkspaceFilesFace | undefined
  ctx.effect(() => {
    const fiber = ctx.inject(['remote.workspaceFiles'], (sub) => {
      evidenceFiles = workspaceFilesOf(sub)
      return () => { evidenceFiles = undefined }
    })
    return () => { fiber.dispose() }
  }, 'dsh-redo: workspace files (optional)')



  // Per-Session caches below are keyed by Session id, but nothing the Host gives
  // this plugin is stable across a Session's lifetime: closing a view releases
  // the Session, and reopening it re-materializes a **new** Session object with a
  // new event window and a new running-state store. One watch per Session is the
  // single place that notices that replacement, so every cached subscription is
  // re-taken instead of listening to a corpse.
  const bindingWatches = new Map<string, BindingWatch>()
  /** Every subscription this plugin takes, torn down with the plugin. */
  const watchStops: (() => void)[] = []
  const bindingWatch = (id: string): BindingWatch => {
    const existing = bindingWatches.get(id)
    if (existing !== undefined) return existing
    let current = clientSessions(ctx).binding(id as SessionId)
    const listeners = new Set<() => void>()
    const sync = (): void => {
      const next = clientSessions(ctx).binding(id as SessionId)
      if (next === current) return
      current = next
      for (const listener of [...listeners]) listener()
    }
    watchStops.push(clientSessions(ctx).retainInfo(id as SessionId).subscribe(sync))
    const watch: BindingWatch = {
      current: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    bindingWatches.set(id, watch)
    return watch
  }

  // Identity-stable running source per Session, so every row shares one
  // subscription instead of resubscribing on each render.
  const runningSources = new Map<string, {
    readonly subscribe: (listener: () => void) => () => void
    readonly isRunning: () => boolean
  }>()
  const runningSource = (id: string) => {
    const existing = runningSources.get(id)
    if (existing !== undefined) return existing
    const watch = bindingWatch(id)
    const listeners = new Set<() => void>()
    let running = watch.current()?.session.getSnapshot().running ?? false
    const notify = (): void => {
      const next = watch.current()?.session.getSnapshot().running ?? false
      if (next === running) return
      running = next
      for (const listener of [...listeners]) listener()
    }
    let subscribed: { readonly session: SessionFace; readonly stop: () => void } | undefined
    /** Move the store subscription onto the Session the Host publishes now. */
    const rebind = (): void => {
      const session = watch.current()?.session
      if (subscribed?.session === session) return
      subscribed?.stop()
      subscribed = session === undefined ? undefined : { session, stop: session.subscribe(notify) }
      notify()
    }
    watchStops.push(watch.subscribe(rebind))
    watchStops.push(() => { subscribed?.stop(); subscribed = undefined })
    rebind()
    const source = {
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      isRunning: () => watch.current()?.session.getSnapshot().running ?? false,
    }
    runningSources.set(id, source)
    return source
  }

  /**
   * This Session's loaded events, unwrapped from their transport envelopes.
   *
   * The window publishes `{ type: 'event', event }` wrappers, not events. Reading
   * a wrapper as an event makes every derivation see `type: 'event'` and answer
   * false — the bug that once made "did this Turn change files" a constant no.
   * Every derivation here goes through this one unwrap so it cannot come back in
   * half the call sites.
   * @param id - Session whose window is read.
   * @returns the loaded events, oldest first; empty while the Session is unbound.
   */
  type EventWindow = SessionEventWindow
  // Note: .agents/notes/implemented/2026-12-10-performance-without-semantic-loss.md
  // The Host's immutable snapshot is the cache key, not a Session id: replaced
  // windows can be collected, and a re-materialized Session cannot reuse stale
  // events. Both live derivation and click-time checks share the same unwrap.
  const eventsByWindow = new WeakMap<EventWindow, readonly SurfaceEventLike[]>()
  const eventsInWindow = (snapshot: EventWindow): readonly SurfaceEventLike[] => {
    const existing = eventsByWindow.get(snapshot)
    if (existing !== undefined) return existing
    const events: SurfaceEventLike[] = []
    for (const entry of snapshot.entries) {
      if (entry.type === 'event') events.push(entry.event)
    }
    eventsByWindow.set(snapshot, events)
    return events
  }
  const windowEvents = (id: string): readonly SurfaceEventLike[] => {
    const binding = clientSessions(ctx).binding(id as SessionId)
    return binding === undefined ? [] : eventsInWindow(binding.eventSource.getSnapshot())
  }

  // Shadowed-set feeds read each Session's own event window, so a retraction
  // stays hidden across reloads instead of coming back with the message it
  // removed.
  const rangeFeeds = new Map<string, RangeFeed>()
  const rangeFeed = (id: string): RangeFeed => {
    const existing = rangeFeeds.get(id)
    if (existing !== undefined) return existing
    let revision = 0
    const listeners = new Set<() => void>()
    /** Bump the revision and wake every row, whatever changed. */
    const notify = (): void => {
      revision += 1
      for (const listener of listeners) listener()
    }
    const publish = (intervals: readonly SupersededInterval[], hidden: readonly number[]) => {
      const previous = RANGES.get(id)
      const previousHidden = HIDDEN_TURNS.get(id)
      // Every accepted event republishes the window; a bulletin per event would
      // re-render every row for nothing, so only a changed table notifies.
      const sameRanges = previous !== undefined
        && previous.length === intervals.length
        && previous.every((interval, index) => (
          interval.from === intervals[index]?.from && interval.to === intervals[index]?.to
        ))
      const sameHidden = previousHidden !== undefined
        && previousHidden.length === hidden.length
        && previousHidden.every((turn, index) => turn === hidden[index])
      RANGES.set(id, intervals)
      HIDDEN_TURNS.set(id, hidden)
      if (sameRanges && sameHidden) return
      notify()
    }
    const watch = bindingWatch(id)
    // The window this feed currently listens on. Identity is the test, not
    // "have I subscribed at all": a reopened Session publishes a different one,
    // and a feed that kept the old subscription silently stopped hearing about
    // every later retraction.
    let subscribed: { readonly source: SessionEventSource; readonly stop: () => void } | undefined
    let lastWindow: EventWindow | undefined
    const affectsVisibility = (event: SurfaceEventLike): boolean => (
      event.type === 'turn/start' || event.type === 'turn/end'
      || event.type === 'user/message' || event.type === 'system/message'
      || (event.surfaceOp !== undefined && covers(RANGES.get(id) ?? [], event.seq))
    )
    const read = (): void => {
      const binding = watch.current()
      if (binding === undefined) {
        // Release both the subscription and its last immutable window.
        subscribed?.stop()
        subscribed = undefined
        lastWindow = undefined
        return
      }
      if (subscribed?.source !== binding.eventSource) {
        subscribed?.stop()
        lastWindow = undefined
        // Subscribe before reading so a live retraction cannot be missed.
        subscribed = { source: binding.eventSource, stop: binding.eventSource.subscribe(read) }
      }
      const snapshot: EventWindow = binding.eventSource.getSnapshot()
      if (snapshot === lastWindow) return
      const previous = lastWindow
      lastWindow = snapshot
      // Only trust the exact delta when no publication was missed. Prepend,
      // replacement and a new source always replay the full durable window.
      // Transient chunks and unrelated log rows cannot affect these two tables;
      // avoid even forcing the Host's lazy history array for those publications.
      if (previous !== undefined && snapshot.revision === previous.revision + 1) {
        const change = snapshot.change
        if (change.kind === 'append'
          && !change.entries.some(entry => entry.type === 'event' && affectsVisibility(entry.event))) return
        if (change.kind === 'settle-assistant'
          && (change.entry === undefined || !affectsVisibility(change.entry.event))) return
      }
      const events = eventsInWindow(snapshot)
      const intervals = deriveIntervals(events)
      publish(intervals, deriveHiddenTurns(events, intervals))
    }
    watchStops.push(watch.subscribe(read))
    watchStops.push(() => { subscribed?.stop(); subscribed = undefined; lastWindow = undefined })
    const feed: RangeFeed = {
      subscribe: (listener) => {
        // A cell can mount before its Session binding exists; every new
        // subscription retries the bind instead of freezing an empty table.
        read()
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      revision: () => revision,
    }
    // Read once at creation, so a caller that only reads the published tables
    // (the hidden-Turn reader below) never sees an empty one.
    read()
    rangeFeeds.set(id, feed)
    return feed
  }
  ctx.effect(() => () => {
    for (const stop of watchStops) stop()
  }, 'dsh-redo: session watches')

  /**
   * Report a chat Conversation that carries no nodes while the Session's own
   * event window does.
   *
   * Assembly follows a Session only while some view retains its `conversation`
   * facet and publishes the empty result otherwise, so this read is not an
   * error and nothing here can repair it. Left unsaid it is invisible: the
   * `/redo` card simply stays in the timeline after a reload. Report it once
   * per Session instead of failing quietly.
   * @param id - Session whose Conversation snapshot came back empty.
   */
  const warnUnassembled = (id: string): void => {
    if (ASSEMBLY_WARNED.has(id)) return
    const binding = clientSessions(ctx).binding(id as SessionId)
    if (binding === undefined) return
    // A brand-new Session opens with metadata rows (`permission/preset`,
    // `sandbox/mode`, `approval/policy`, `session/end-seed`) that produce zero
    // Chat nodes. Only a window carrying real conversation activity while Chat
    // has zero nodes means the view forgot to retain `{ facets: { conversation: true } }`.
    let events = 0
    for (const entry of binding.eventSource.getSnapshot().entries) {
      if (entry.type !== 'event') continue
      const kind = entry.event.type
      if (kind === 'user/message' || kind === 'assistant/message' || kind === 'command/run' || kind === 'turn/start') {
        events += 1
      }
    }
    if (events === 0) return
    ASSEMBLY_WARNED.add(id)
    console.warn(
      `[dsh-redo] session ${id}: the chat Conversation is not assembled (${events} conversation events, no nodes),`
      + ' so a retracted command card cannot be hidden. A view must retain the Session with'
      + ' `{ facets: { conversation: true } }`.',
    )
  }

  // Identity-stable per Session: the row effect depends on this reader, and a
  // fresh closure each render would re-hide the same rows on every refresh.
  const commandKeyReaders = new Map<string, () => readonly string[]>()
  const shadowedCommandKeys = (id: string): (() => readonly string[]) => {
    const existing = commandKeyReaders.get(id)
    if (existing !== undefined) return existing
    let previous: unknown
    let previousRevision = -1
    let keys: readonly string[] = []
    const clear = (): void => { previous = undefined; previousRevision = -1; keys = [] }
    // Chat builders publish a new snapshot for every node update. A rewind can
    // change the verdict even before that publication, so key on both facts.
    // Never hold a released Session's node store in this reader's cache.
    watchStops.push(bindingWatch(id).subscribe(clear))
    watchStops.push(clear)
    const read = (): readonly string[] => {
      const snapshot = ctx.uiConversation.binding(id as SessionId).target('chat').getSnapshot()
      if (snapshot === undefined) {
        clear()
        warnUnassembled(id)
        return keys
      }
      const revision = rangeFeed(id).revision()
      if (snapshot === previous && revision === previousRevision) return keys
      // `ChatNodeStore` is a live reader with `values()`, not a Map, so there is
      // no `size` to ask. One `values()` read answers both questions — empty,
      // and which nodes to inspect — instead of traversing the store twice.
      // `order` is not a substitute for the same reason: it lists visible nodes
      // only, so a conversation holding nothing but hidden ones would read as
      // empty here and its command cards would survive a retraction.
      const nodes = snapshot.nodes.values()
      if (nodes.length === 0) {
        clear()
        warnUnassembled(id)
        return keys
      }
      const next: string[] = []
      for (const value of nodes) {
        const key = hideCommandCard(
          { kind: value.kind, data: value.data },
          (seq) => isSupersededSeq(id, seq),
        )
        if (key !== undefined) next.push(key)
      }
      previous = snapshot
      previousRevision = revision
      keys = next
      return keys
    }
    commandKeyReaders.set(id, read)
    return read
  }

  // The hidden-Turn table lives on the feed, so reading it also starts the feed
  // and binds it to the Session's event window.
  const hiddenTurnReaders = new Map<string, () => readonly number[]>()
  const hiddenTurns = (id: string): (() => readonly number[]) => {
    const existing = hiddenTurnReaders.get(id)
    if (existing !== undefined) return existing
    const read = (): readonly number[] => {
      rangeFeed(id)
      return HIDDEN_TURNS.get(id) ?? []
    }
    hiddenTurnReaders.set(id, read)
    return read
  }

  /**
   * Run one `/redo` call and classify the handler's own outcome.
   *
   * `Session.command()` projects the execution to `{ matched }` and drops the
   * handler result, so a refused click would be indistinguishable from a
   * written retraction there. This asks the composer's own Remote instead, and
   * returns both halves of the answer: the verdict, and the handler text (a
   * restore reports its counts only in that text).
   *
   * @param target - Session whose command runs.
   * @param line - the command line, e.g. `/redo 12 files`.
   * @returns the verdict and the handler's own text.
   */
  const executeRedo = async (
    target: SessionId,
    line: string,
  ): Promise<{ readonly verdict: CommandVerdict; readonly text: string | undefined }> => {
    const run = await remoteCommands(ctx).commands.execute(target, line, [])
    return { verdict: classifyCommandRun(run), text: commandRunText(run) }
  }

  /**
   * Hand the keyboard back to a Session's composer.
   *
   * `InputActions` has no `focus()`; the method lives on the per-Session
   * `SessionInput`, which is reached through the Session's own scope — the same
   * route the shipped queue dock takes. Every hop is checked rather than
   * assumed: a row can render before its Session is retained, and a retraction
   * that already succeeded must not report a failure because the composer
   * happened to be unreachable.
   *
   * @param id - Session whose composer takes the focus.
   */
  const focusComposer = (id: string): void => {
    const sessions = clientSessions(ctx)
    if (typeof sessions.scope !== 'function') return
    const actx = sessions.scope(id as SessionId)
    if (actx === undefined) return
    const input = (actx.get('conversation') as ConversationInputFace | undefined)?.input?.for(actx)
    if (input === undefined) return
    input.focus()
  }

  // One unfinished action per Session. The message row opens it; the dock panel
  // renders it and carries it out. Nothing here is persisted or replayed.
  const operations = new Map<string, SessionOperations>()
  const operationFeeds = new Map<string, OperationFeed>()
  /** One in-flight snapshot-evidence query per Session; a new one aborts it. */
  const evidenceQueries = new Map<string, AbortController>()
  watchStops.push(() => {
    for (const controller of evidenceQueries.values()) controller.abort()
    evidenceQueries.clear()
    operations.clear()
    operationFeeds.clear()
  })
  const operationsOf = (id: string): SessionOperations => {
    const existing = operations.get(id)
    if (existing !== undefined) return existing
    const created = new SessionOperations()
    operations.set(id, created)
    return created
  }
  /** Identity-stable feed for one Session, so seats do not resubscribe per render. */
  const operationFeed = (id: string): OperationFeed => {
    const existing = operationFeeds.get(id)
    if (existing !== undefined) return existing
    const store = operationsOf(id)
    const feed: OperationFeed = { subscribe: store.subscribe, snapshot: store.getSnapshot }
    operationFeeds.set(id, feed)
    return feed
  }

  /** The binding the Host publishes right now, if the Session is retained. */
  const currentBinding = (id: string): ClientBinding | undefined => clientSessions(ctx).binding(id as SessionId)

  /**
   * Whether the span the user confirmed is still the span that would be lost.
   *
   * The confirmation is rendered from an event-window read; a Turn may finish
   * or a retraction may land before the button is pressed. Re-reading here and
   * refreshing the copy is what keeps the promise ("N turns leave") true.
   * @param id - owning Session.
   * @param action - the choice that was shown.
   * @returns true when the later-Turn count or file evidence changed.
   */
  const rangeMoved = (id: string, action: PendingAction): boolean => {
    const events = windowEvents(id)
    return countLaterTurns(events, action.target) !== action.laterTurns
      || turnFileChanges(events, action.target) !== action.fileChanges
  }

  /**
   * The checks every destructive commit repeats after an await.
   * @param id - owning Session.
   * @param binding - the generation the action started against.
   * @param target - message seq the action names.
   * @returns the refusal, or undefined when the action may run.
   */
  const commitFailure = (id: string, binding: ClientBinding, target: number): OperationFailure | undefined => {
    if (isSupersededSeq(id, target)) return { ok: false, code: 'superseded' }
    const next = currentBinding(id)
    if (next === undefined || next !== binding) return { ok: false, code: 'not-open' }
    if (next.session.getSnapshot().running) return { ok: false, code: 'running' }
    return undefined
  }

  /**
   * The post-retraction generation check.
   *
   * The target is superseded by design at this point (the replacement covers
   * it), so only the generation and the running flag are re-tested: a send into
   * a different generation, or one that would be silently queued behind a new
   * Turn, must hand the content back instead.
   * @param id - owning Session.
   * @param binding - the generation the operation started against.
   * @returns the refusal, or undefined when the send may proceed.
   */
  const generationFailure = (id: string, binding: ClientBinding): OperationFailure | undefined => {
    const next = currentBinding(id)
    if (next === undefined || next !== binding) return { ok: false, code: 'not-open' }
    if (next.session.getSnapshot().running) return { ok: false, code: 'running' }
    return undefined
  }

  /**
   * Retract one message and everything after it, after re-reading its images.
   *
   * The images are read **before** the command: the retraction is permanent, so
   * an image that can no longer be read has to stop the click while the message
   * is still in the conversation. The read waits, so the target, the Session
   * generation and the span are re-checked afterwards.
   *
   * @param id - owning Session.
   * @param binding - the generation the operation started against.
   * @param action - the confirmed choice.
   * @param restore - also put the span's files back before writing the replacement.
   * @returns the files read for the recovery payload, or the failure.
   */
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
    // The Host performs and awaits the retraction itself, so this verdict IS the
    // retraction: the full acknowledgment is read, not just "the command
    // matched", because a refused click must hand nothing back.
    const { verdict } = await executeRedo(
      id as SessionId,
      restore ? `/redo ${String(action.target)} files` : `/redo ${String(action.target)}`,
    )
    if (!verdict.ok) return verdict
    return { ok: true, files }
  }

  /**
   * Regenerate a message through the Host's own retry mode.
   *
   * The Host reads the target's durable content from its own log, rewinds inside
   * the turn it opens, and appends the new message — so no prompt, no base64 and
   * no client-side queue decision stand between the click and the Host's own
   * admission. What the client still owns is the hand-off: when the Host reports
   * that the rewind happened but the new message was not admitted, the text comes
   * back to the panel instead of vanishing with the shadowed span.
   *
   * @param id - owning Session.
   * @param binding - the generation the operation started against.
   * @param action - the confirmed choice.
   * @param restore - run the strict file restore before regenerating.
   * @returns acceptance, or the failure (with the text when the rewind already ran).
   */
  const retryAction = async (
    id: string,
    binding: ClientBinding,
    action: PendingAction,
    restore: boolean,
  ): Promise<{ readonly ok: true } | OperationFailure> => {
    const before = commitFailure(id, binding, action.target)
    if (before !== undefined) return before
    if (rangeMoved(id, action)) return { ok: false, code: 'changed', committed: false }
    // The Host re-checks all of this itself; these checks are here so a click can
    // fail fast with the same reason instead of waiting for a turn that will be
    // refused anyway.
    const { verdict, text } = await executeRedo(
      id as SessionId,
      `/redo ${String(action.target)} ${restore ? 'retry-files' : 'retry'}`,
    )
    if (verdict.ok) return { ok: true }
    if (retryCommittedButNotSent(text)) {
      // Rewound but not sent: the message is out of the log now, so the text has
      // to come back somewhere. The images' bytes were never read here, which is
      // why the payload carries the text only and says nothing about attachments.
      return { ok: false, code: 'rejected', message: text, committed: true, files: [] }
    }
    return { ...verdict, committed: false }
  }


  /**
   * Put the span's files back without touching the conversation.
   * @param id - owning Session.
   * @param target - message seq whose Turns are restored.
   * @returns the Host's counts, or why nothing was restored.
   */
  const restoreFilesAction = async (id: string, target: number): Promise<RestoreOutcome> => {
    const binding = currentBinding(id)
    if (binding === undefined) return { ok: false, code: 'not-open' }
    if (binding.session.getSnapshot().running) return { ok: false, code: 'running' }
    if (isSupersededSeq(id, target)) return { ok: false, code: 'superseded' }
    // Pass the Host's own verdict through: the handler distinguishes "this Turn
    // changed no files" from "that command is not registered", and flattening
    // both into 'command' told the user the plugin was not loaded while it was.
    const { verdict, text } = await executeRedo(id as SessionId, `/redo ${String(target)} restore`)
    if (!verdict.ok) return { ok: false, code: verdict.code, message: verdict.message }
    // The counts only exist in the handler's own line, so an unreadable one is
    // reported rather than rendered as a row of zeros.
    const counts = parseRestoreSummary(text)
    if (counts === undefined) return { ok: false, code: 'rejected', message: text }
    // The Host appends why a loose range was incomplete; dropping it would turn
    // a partial restore into a clean-looking count line.
    const detail = restoreDetail(text)
    return {
      ok: true,
      restored: counts.restored,
      removed: counts.removed,
      skipped: counts.skipped,
      ...detail === undefined ? {} : { detail },
    }
  }

  /**
   * Carry out the confirmation the Session currently holds.
   *
   * One operation at a time: the store is claimed before the first await and
   * released in `finally`, so a second click cannot interleave a retraction or
   * replace the recovery payload of the first.
   *
   * @param id - owning Session.
   * @param mode - which of the confirmation's choices was pressed.
   */
  const runOperation = async (id: string, mode: OperationMode): Promise<void> => {
    const store = operationsOf(id)
    const action = store.getSnapshot().pending
    if (action === undefined || !store.begin()) return
    try {
      const binding = currentBinding(id)
      if (binding === undefined) {
        store.fail({ ok: false, code: 'not-open' })
        return
      }
      if (binding.session.getSnapshot().running) {
        store.fail({ ok: false, code: 'running' })
        return
      }
      if (isSupersededSeq(id, action.target)) {
        store.fail({ ok: false, code: 'superseded' })
        return
      }
      if (rangeMoved(id, action)) {
        const events = windowEvents(id)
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
            const events = windowEvents(id)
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
        // The message is out of the log now; the panel adopts this unless the
        // composer stopped being the exact draft the user confirmed over.
        store.recover(recoveryFor(action, binding, result.files))
        return
      }
      const result = await retryAction(id, binding, action, restore)
      if (result.ok) return
      // A 'changed' span is not a failure the user has to dig out of: keep the
      // confirmation open with the span that exists now, and say it moved.
      if (result.code === 'changed') {
        const events = windowEvents(id)
        store.stale({
          ...action,
          laterTurns: countLaterTurns(events, action.target),
          fileChanges: turnFileChanges(events, action.target),
        })
        return
      }
      // Only a step that actually removed the message hands its content back.
      // Whether that happened is a stated phase, not a guess from how many images
      // the message carried: a pure-text retraction that failed to re-send used
      // to lose its text, and an unread image used to claim a retraction that
      // never ran.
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

  /**
   * Read this span's snapshot evidence, once, for the confirmation that is open.
   *
   * One query per confirmation, with its own controller: a second confirmation
   * aborts the first (its answer would describe another span), and so does
   * cancelling or running the operation. The answer is **evidence about the
   * index**, not a restore guarantee — the Host still runs its own strict
   * pre-flight when the user commits — and a missing service, a missing boot row
   * or a refused read all end as `unknown`, which the panel words as such.
   *
   * @param id - owning Session.
   * @param action - the confirmation this answer belongs to.
   */
  const startEvidence = (id: string, action: PendingAction): void => {
    evidenceQueries.get(id)?.abort()
    const controller = new AbortController()
    evidenceQueries.set(id, controller)
    const span = turnSpan(windowEvents(id), action.target)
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
        // The window could not name the span; say exactly that instead of
        // borrowing the target's seq as if it were a Turn.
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

  /**
   * Open one confirmation, or start the provably safe retry immediately.
   * @param id - owning Session.
   * @param action - the durable facts captured from the Turn-tail row.
   * @param instant - skip the confirmation and run it now.
   */
  const openAction = (id: string, action: PendingAction, instant: boolean): void => {
    const store = operationsOf(id)
    const current = store.getSnapshot()
    if (current.busy || current.pending !== undefined) return
    if (!store.open(action)) return
    startEvidence(id, action)
    if (instant) void runOperation(id, 'retry')
  }

  /**
   * Build the payload one committed action hands back.
   *
   * The confirmation's own composer facts travel with the content, so the panel
   * can decide later whether the composer is still the one the user confirmed
   * over. Automatic adoption needs both an empty composer at confirmation time
   * **and** a known draft revision: a composer that was mid-submission has no
   * revision to compare against, so it never auto-adopts.
   *
   * @param action - the confirmed choice.
   * @param binding - the generation the content was read from.
   * @param files - image bytes read before the permanent step.
   * @returns the payload the panel holds until it is adopted or discarded.
   */
  const recoveryFor = (action: PendingAction, binding: ClientBinding, files: readonly File[]): RecoveryContent => ({
    text: action.text,
    files,
    auto: action.composerEmpty && action.draftRev !== undefined,
    generation: binding,
    draftRev: action.draftRev,
    attachmentIds: action.attachmentIds,
  })

  /**
   * The live composer state of a Session, or undefined when it is unreachable.
   *
   * Read at the moment of adoption rather than from a render: a click can land
   * after the user typed, and the whole point of the check is to notice that.
   *
   * @param id - owning Session.
   * @returns the current input state, or undefined when the composer is gone.
   */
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

  /**
   * Put recovered content back into the composer.
   *
   * Two callers with different rights: the panel's automatic adoption may only
   * overwrite the composer it confirmed over, while the user's explicit click may
   * deliberately replace whatever is there now. Both re-check the Session
   * generation and the phase first, because a submission started meanwhile would
   * make the write land in a composer that is already sending.
   *
   * Focus first, then the draft, then the attachments — the composer's `focus()`
   * restores the caret it last held, so focusing afterwards would drag it back to
   * the start. `setDraft` returns nothing, so the draft is read back and a
   * mismatch keeps the payload instead of declaring success.
   *
   * @param id - owning Session.
   * @param recovery - the content to hand back.
   * @param inputActions - live composer actions of the mounted panel.
   * @param automatic - true for the panel's implicit adoption, false for a click.
   */
  const adopt = (
    id: string,
    recovery: RecoveryContent,
    inputActions: InputActionsFace,
    automatic: boolean,
  ): void => {
    const store = operationsOf(id)
    const live = liveInput(id)
    if (live === undefined || currentBinding(id) !== recovery.generation) {
      store.fail({ ok: false, code: 'not-open' })
      return
    }
    if (live.phase !== 'plain') {
      store.fail({ ok: false, code: 'running' })
      return
    }
    if (automatic) {
      // The draft the confirmation was opened over must still be the draft the
      // composer holds: an edit that was cleared, or one replaced by another
      // value, has moved the revision and permanently withdrew this right.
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
        // The composer did not take the text (it was frozen between the check and
        // the write). The payload stays where the user can still adopt it.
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

  // The seat that keeps retracted Turns off the screen. It is deliberately not
  // the action seat: that one unmounts with the Turn a retraction removes.
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'redo-visibility',
    inject: (sessionId: string): RedoVisibilityInjected => ({
      sessionId: sessionId as SessionId,
      subscribeSuperseded: rangeFeed(sessionId).subscribe,
      supersededRevision: rangeFeed(sessionId).revision,
      hiddenTurns: hiddenTurns(sessionId),
      shadowedCommandKeys: shadowedCommandKeys(sessionId),
    }),
  }, RedoVisibility))

  const cancelOperation = (sessionId: string): void => {
    evidenceQueries.get(sessionId)?.abort()
    operationsOf(sessionId).cancel()
  }

  // The composer-side recovery and fallback seat above the composer card.
  // Confirmations open in place inside the clicked Turn's `turnTail`; this seat
  // stays alive after a retraction hides that Turn so recovered text/images and
  // post-commit errors always have a live surface.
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

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    // A fresh id adds an entry beside the host's own tail content; it replaces nothing.
    id: 'redo-actions',
    locale: NS,
    inject: (sessionId: string): RedoTailInjected => ({
      subscribeRunning: runningSource(sessionId).subscribe,
      isRunning: runningSource(sessionId).isRunning,
      operations: operationFeed(sessionId),
      openAction: (action, instant) => { openAction(sessionId, action, instant) },
      run: (mode) => runOperation(sessionId, mode),
      cancel: () => { cancelOperation(sessionId) },
      dismiss: () => { operationsOf(sessionId).clearFeedback() },
      laterTurns: (target) => {
        // An unbound Session cannot say what follows the message. `undefined`
        // makes the UI ask first, which is the safe answer for a permanent
        // retraction; reporting zero would let it skip the confirmation.
        if (currentBinding(sessionId) === undefined) return undefined
        return countLaterTurns(windowEvents(sessionId), target)
      },
      fileChanges: (target) => turnFileChanges(windowEvents(sessionId), target),
    }),
  }, RedoTurnTail))
}

export type { RedoKey }
export { RedoTurnTail, RedoOperationPanel, RedoVisibility }
