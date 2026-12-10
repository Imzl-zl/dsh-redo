/**
 * dsh-redo — browser half.
 *
 * Replaces the keyed `user` Chat node cell so one human message gains three
 * actions: copy it, retract it, or regenerate the same span. `撤回` is an
 * immediate retraction the Host performs: a click runs `/redo <seq>`, the Host
 * writes the surface replacement and settles the command, and only after that
 * does this row refill the composer with the message's text and stage its
 * images as drafts. Nothing is armed locally, so a retraction the Host refused
 * can never leave the composer holding content for a message that is still in
 * the conversation.
 *
 * Replacing an occupied keyed cell is a supported extension point, but it means
 * this package owns the user row's layout. The bubble itself is still the
 * shipped `conversation.chat.user.content` Factory, and the surrounding chrome
 * rebuilds what the shipped row had — clock, copy — so a message loses nothing
 * when this plugin is installed. Every action sits next to the shipped
 * affordances, uses their metrics, and disappears into the same hover-reveal
 * behaviour the shipped row uses for older Turns.
 *
 * The log is append-only, so a retraction shadows an interval instead of
 * deleting it. A shadowed message is not in the conversation any more, so its
 * row renders nothing at all — the replacement message takes the same place on
 * screen the old one had. Dimming it instead made a retraction look exactly
 * like sending the same text again by hand, which is the one thing these
 * actions exist to avoid.
 *
 * Which intervals are shadowed is read back from the Session's own event window
 * (`deriveIntervals`): every retraction is a `surfaceOp: replace` append, so the
 * log already answers it, and a reload keeps the message hidden. Both entry
 * points cover the same ground — the immediate retraction and the retry —
 * because neither needs to remember anything client-side.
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
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionEventSource, SessionEventWindow, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ChatNodeViewProps, UserContentAttachment, UserContentData, UserMessageNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
// Type-only: pulls the client Session service (`ctx.sessions`) and the SlotMap merge.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls `ctx.conversation`, `ctx.uiConversation`, and the `chat` target merge.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { classifyCommandRun, commandRunText, type CommandRun, type CommandVerdict } from './command-run.ts'
import { hideCommandCard } from './command-cards.ts'
import {
  countLaterTurns, covers, deriveHiddenTurns, deriveIntervals, turnChangedFiles,
  type SupersededInterval, type SurfaceEventLike,
} from './intervals.ts'
import { parseRestoreSummary, REDO_PREFIX, type RestoreCounts } from '../protocol.ts'
import { en, zh, type RedoKey } from './locales.ts'

export const inject = ['slots', 'sessions', 'conversation', 'uiConversation', 'locale', 'remote', 'remote.commands']

/** Dictionary namespace owned by this plugin. */
const NS = 'redo'

/** Title/summary shown in the Plugins page for this browser contribution. */
export const description = 'Copy, retract, or regenerate a sent user message in place'

/** Outcome of one redo action, already localized by the caller. */
type RedoResult =
  | { readonly ok: true }
  | {
    readonly ok: false
    readonly code: 'not-open' | 'rejected' | 'command' | 'attachment' | 'superseded' | 'running'
    readonly message?: string
    /**
     * Composer drafts carrying this click's content back, when the action had
     * already removed the message from the log before it failed.
     *
     * Only a regenerate-with-restore can produce this: it retracts first and
     * sends second, so a failed send would otherwise destroy the very text and
     * images it was asked to regenerate.
     */
    readonly draftIds?: readonly DraftId[]
  }

/** The failing branch of {@link RedoResult}. */
type RedoFailure = Extract<RedoResult, { readonly ok: false }>

/** Image media types the prompt channel accepts. */
type ImageMediaType = ImageAttachmentRef['mediaType']

/**
 * Bytes read back from the attachment store.
 *
 * Named because `File` only accepts an `ArrayBuffer`-backed view: the store
 * returns a plain buffer, and saying so once keeps every caller from asserting.
 */
type StoredBytes = Uint8Array<ArrayBuffer>

/** One part a retry re-sends: the message text, or a stored image read back by bytes. */
type RedoPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }

/** Full props of the replaced user-message cell. */
type RedoUserMessageProps = Omit<ChatNodeViewProps<'user'>, 't'> & PropsLocale<'redo'> & InjectFace<RedoInjected>

/** Request-id type of the Session prompt call. */
type PromptRequestId = NonNullable<Parameters<SessionFace['prompt']>[3]>

/** Content parts accepted by the Session prompt call. */
type PromptParts = Parameters<SessionFace['prompt']>[0]

/** One composer draft id, derived from the published input actions. */
type DraftId = Parameters<RedoUserMessageProps['inputActions']['addAttachments']>[0][number]

/** What retracting one message produced: the drafts, or the failure to show. */
export type RetractResult = {
  /** The retraction landed; these drafts replace the images it removed. */
  readonly ok: true
  /** Composer drafts minted after the Host confirmed the retraction. */
  readonly draftIds: readonly DraftId[]
} | RedoFailure

/** A file restore either reports its counts or says why nothing happened. */
export type RestoreOutcome = ({ readonly ok: true } & RestoreCounts) | RedoFailure

/** Business face injected into the user-message row. */
export interface RedoInjected {
  /** Session this row belongs to, used to scope the superseded table. */
  readonly sessionId: SessionId
  /** Active locale id, used for the message clock. */
  readonly localeId: string
  /**
   * Rewind the model context to just before `target` and send `parts` as the
   * next turn, without touching the composer.
   *
   * `restore` selects which of the two rewinds this is: without it the prompt
   * itself carries the rewind (`redo:<target>:<uuid>`), one turn, no extra
   * round-trip; with it the click runs `/redo <target> files` first — the only
   * place a strict file restore exists — and sends the same content only after
   * that agreed.
   *
   * @param target - session seq of the message being replaced.
   * @param parts - text and images to send, in display order.
   * @param restore - also put those Turns' files back before the new prompt.
   * @returns acceptance, or the failure the UI should show.
   */
  resend: (target: number, parts: readonly RedoPart[], restore: boolean) => Promise<RedoResult>
  /**
   * Retract `target` and every later Turn right now, and stage the message's
   * images as composer drafts once the Host confirms it.
   *
   * The Host command performs the retraction and is awaited, so there is no
   * armed state: the drafts exist only if the message really left the log.
   *
   * @param target - session seq of the message being retracted.
   * @param images - stored images to stage, in display order.
   * @param restore - also put the files those Turns changed back first.
   * @returns the draft ids the caller adds to the composer, or the failure to show.
   */
  retract: (target: number, images: readonly ImageAttachmentRef[], restore: boolean) => Promise<RetractResult>
  /**
   * Hand the keyboard back to this Session's composer.
   *
   * `InputActions` — the face a row is given — has no `focus()`; it lives on the
   * per-Session `SessionInput`, which is reached through the Session's own scope.
   * Called after the composer is refilled, so the user can type immediately
   * instead of clicking the input box first. A row whose Session is not retained
   * yet simply skips it.
   */
  focusComposer: () => void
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
   * Observe whether this Session is generating. Redo stays unavailable while
   * it is: a retraction mid-turn would rewrite the turn in flight, and stopping
   * the running answer is the user's own decision.
   */
  subscribeRunning: (listener: () => void) => () => void
  /** @returns whether this Session is generating right now. */
  isRunning: () => boolean
  /**
   * Observe this Session's shadowed intervals, read from its event window. A row
   * subscribes so a retraction lands on screen without a reload.
   */
  subscribeSuperseded: (listener: () => void) => () => void
  /** @returns the interval revision, the `useSyncExternalStore` snapshot. */
  supersededRevision: () => number
  /**
   * @param seq - message seq to test.
   * @returns whether the message was removed from the conversation by a retraction.
   */
  isHidden: (seq: number) => boolean
  /**
   * DOM node keys of shadowed rows the Chat flow renders outside any Turn — a
   * slash-command card carries no `data-chat-turn`, so hiding the Turn is not
   * enough to take the `redo` that caused this retraction off the screen.
   * @returns the `data-chat-node-key` suffixes to hide.
   */
  shadowedCommandKeys: () => readonly string[]
  /**
   * Every Turn a retraction reached into, whether or not it renders a message
   * of this plugin's. A goal round or a notice-woken Turn renders no `user`
   * cell, so nothing inside it could hide it — this read is what takes those
   * Turns off the screen.
   * @returns the Turn numbers to hide, ascending.
   */
  hiddenTurns: () => readonly number[]
  /**
   * Whether the Turn holding `target`, or any later live Turn, changed files.
   *
   * Answered from the Session's own event window (see `turnChangedFiles`): the
   * shipped `workspace-changes` recorder appends one `workspace/changes` event
   * for exactly the Turns that changed something. Asking the Host instead would
   * append a visible command card to the transcript for a question the user
   * never asked.
   *
   * @param target - session seq of the message about to be retracted.
   * @returns whether a file change is in the span the retraction would undo.
   */
  changedFiles: (target: number) => boolean
  /**
   * Put the files those Turns changed back and leave the conversation alone.
   * @param target - session seq whose Turn is restored.
   * @returns the Host's counts, or why nothing was restored.
   */
  restoreFiles: (target: number) => Promise<RestoreOutcome>
}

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

/** One observer and candidate index per flow, shared by all mounted user cells. */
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

/** Split durable content blocks into the Factory's prepared shape. */
function contentParts(content: readonly unknown[]): {
  text: string
  attachments: UserContentAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: UserContentAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const candidate = block as { type?: string; text?: string; attachment?: never }
    if (candidate.type === 'text' && typeof candidate.text === 'string') texts.push(candidate.text)
    else if (candidate.type === 'image' && candidate.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: candidate.attachment } })
    } else if (candidate.type === 'file' && candidate.attachment !== undefined) {
      attachments.push({ type: 'file', file: candidate.attachment })
    } else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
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

/**
 * Build the prompt parts for one retry: the text, then the images in display order.
 * @param text - message text; blank text contributes no part.
 * @param images - stored images, in display order.
 * @returns ordered prompt parts.
 */
function partsFor(text: string, images: readonly ImageAttachmentRef[]): RedoPart[] {
  const parts: RedoPart[] = []
  if (text.trim() !== '') parts.push({ type: 'text', text })
  for (const attachment of images) parts.push({ type: 'image', attachment })
  return parts
}

/** Base64-encode stored bytes without spreading a huge array into one call. */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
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
  return new File(
    [bytes],
    attachment.name ?? `redo-${String(target)}-${String(index)}.${extensionOf(attachment.mediaType)}`,
    { type: attachment.mediaType },
  )
}

/** Write text the way the shipped message actions do, with a non-secure fallback. */
async function copyText(text: string): Promise<boolean> {
  if (text === '') return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  }
}

/**
 * Format the message clock the way the shipped actions row does: time of day
 * for today, month/day for older messages in this year, full date beyond.
 * @param time - Unix epoch ms.
 * @param localeId - active locale id.
 * @returns the clock label.
 */
function clockLabel(time: number, localeId: string): string {
  const when = new Date(time)
  const now = new Date()
  const sameDay = when.getFullYear() === now.getFullYear()
    && when.getMonth() === now.getMonth()
    && when.getDate() === now.getDate()
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : when.getFullYear() === now.getFullYear()
      ? { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }
      : { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }
  // A bad locale id is a configuration boundary, not a message bug: fall back
  // to the browser's own locale instead of failing the whole row.
  try {
    return new Intl.DateTimeFormat(localeId, options).format(when)
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(when)
  }
}

/** Prefer the platform UUID generator; fall back when the page is not a secure context. */
function uuid(): string {
  const generator = globalThis.crypto as { randomUUID?: () => string } | undefined
  if (typeof generator?.randomUUID === 'function') return generator.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** Shipped-style icon for the copy action. */
function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.75" y="5.75" width="7.5" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.1" />
      <path
        d="M10.25 3.5c0-.69-.56-1.25-1.25-1.25H3.75c-.69 0-1.25.56-1.25 1.25V8c0 .69.56 1.25 1.25 1.25"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** Shipped-style icon for the copied confirmation. */
function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8.4 6.3 11.5 12.8 4.7"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Shipped-style icon for the retract action: a rewind arrow.
 *
 * Not a trash can. The action does remove something permanently, but what it
 * removes is "this message and everything after it" — a *return to before this
 * message*, which is also why the text comes back to the composer. A bin read as
 * "delete this one message" and sat next to a refresh arrow with no label to
 * correct it.
 */
function RetractIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.4 3.5 3.1 6.8l3.3 3.3"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3.1 6.8h6.3a3.3 3.3 0 0 1 3.3 3.3v1.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * One user bubble with its clock and the copy / regenerate / retract actions,
 * plus the inline confirmation each destructive action needs.
 * @param props - node data, the shipped content Factory, copy, the redo
 *   actions, and the Session's published input face.
 * @returns the user row.
 */
function RedoUserMessage({
  node, renderFactorySlot, loadImage, t, resend, retract, focusComposer, laterTurns, subscribeRunning, isRunning,
  sessionId, localeId, inputActions, useInput, subscribeSuperseded, supersededRevision, isHidden,
  shadowedCommandKeys, hiddenTurns, changedFiles, restoreFiles,
}: RedoUserMessageProps) {
  const data = node.data as UserMessageNode & {
    readonly referenceLabels?: readonly string[]
    readonly skillNames?: readonly string[]
  }
  const parts = useMemo(() => contentParts(data.content), [data.content])
  const content = useMemo<UserContentData>(() => ({
    text: parts.text,
    attachments: parts.attachments,
    extraBlocks: parts.rest,
    ...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels },
  }), [parts, data.referenceLabels])
  const facts = useMemo(() => ({
    ...data.referenceLabels === undefined ? {} : { sessionLabels: data.referenceLabels },
    ...data.skillNames === undefined ? {} : { skillNames: data.skillNames },
  }), [data.referenceLabels, data.skillNames])

  // Re-render when this Session's shadowed set changes — a retraction landing,
  // or a retry replacing a message — so a removed row stops rendering without
  // waiting for its own data to change. The revision is also the signal both DOM
  // effects below depend on, so a retraction reaches the screen without a reload.
  const revision = useSyncExternalStore(subscribeSuperseded, supersededRevision)
  const hidden = isHidden(data.seq)
  // Only the fields that matter here: the published input state carries much
  // more, and depending on the whole shape would break on an upstream addition.
  const composerOccupied = useInput((state: { readonly draft: string; readonly attachmentIds: readonly unknown[] }) =>
    state.draft.trim() !== '' || state.attachmentIds.length > 0)

  const rowRef = useRef<HTMLDivElement | null>(null)

  // The Turns the retraction reached into, whether or not one of them renders
  // this plugin's own cell. A goal round or a notice-woken Turn renders none, so
  // nothing inside it could hide it — the table is read from the log instead.
  //
  // This is the ONLY Turn-hiding pass, and it is deliberately not gated on
  // `hidden`: a row whose own message survived still has to take its retracted
  // neighbours off the screen, and a row that is itself gone still has to hide
  // the Turns after it. Retraction-only Turns are already in the table, so a
  // second effect looking at this row's own Turn would only duplicate the work
  // and race the marks.
  useLayoutEffect(() => {
    const flow = rowRef.current?.closest('[data-slot="conversation.chat.flow"]') ?? null
    if (flow === null) return undefined
    markTurn(flow, 'turn', hiddenTurns)
    return () => { unmarkTurn(flow, 'turn', hiddenTurns) }
  }, [hiddenTurns, revision])

  // The command card is a separate concern from the row: a file restore writes a
  // `command/run` card but retracts nothing, so the row's own hidden state says
  // nothing about it. This effect keys off the card list instead, and hides by
  // suffix because the card is not inside the row at all. `revision` is a
  // dependency because the verdict "was its target retracted" changes when the
  // log does, not when the row re-renders for some other reason.
  useLayoutEffect(() => {
    const flow = rowRef.current?.closest('[data-slot="conversation.chat.flow"]') ?? null
    if (flow === null) return undefined
    markTurn(flow, 'command', shadowedCommandKeys)
    return () => { unmarkTurn(flow, 'command', shadowedCommandKeys) }
  }, [shadowedCommandKeys, revision])

  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  // Which confirmation is open, if any. Both actions that reach into the log ask
  // first; `撤回` always does, because it is permanent.
  const [confirming, setConfirming] = useState<'retry' | 'retract' | undefined>(undefined)
  const [dropCount, setDropCount] = useState<number | undefined>(undefined)
  const [hasFiles, setHasFiles] = useState(false)
  const [restored, setRestored] = useState<RestoreCounts | undefined>(undefined)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  const restoredTimer = useRef<number | null>(null)

  const layout = useMemo(() => redoLayout(data.content), [data.content])
  // Images are carried over by reading their bytes back; files are not, and an
  // unknown block is content this plugin cannot reproduce.
  const editable = !layout.blockedByFile && !layout.blockedByOther
  const actionable = editable && (layout.text.trim() !== '' || layout.images.length > 0)
  const running = useSyncExternalStore(subscribeRunning, isRunning)
  const canAct = actionable && !running

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    if (restoredTimer.current !== null) window.clearTimeout(restoredTimer.current)
  }, [])

  const fail = useCallback((result: RedoFailure): string => {
    if (result.code === 'not-open') return t('error.notOpen')
    if (result.code === 'command') return t('error.command')
    if (result.code === 'attachment') return t('error.attachment')
    if (result.code === 'superseded') return t('error.superseded')
    if (result.code === 'running') return t('error.running')
    return result.message === undefined || result.message === '' ? t('error.rejected') : result.message
  }, [t])

  /** Close the open confirmation; every action starts by leaving that state. */
  const closeConfirmation = useCallback(() => {
    setConfirming(undefined)
    setHasFiles(false)
  }, [])

  const runRetry = useCallback(async (restore = false) => {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    closeConfirmation()
    try {
      const result = await resend(data.seq, partsFor(layout.text, layout.images), restore)
      if (!result.ok) {
        setFailure(fail(result))
        // A regenerate-with-restore retracts before it sends. When the send then
        // fails, the message is already out of the log — the drafts the call
        // handed back are the only thing between that failure and losing it.
        if (result.draftIds !== undefined) {
          inputActions.setDraft(layout.text)
          inputActions.addAttachments(result.draftIds)
        }
      }
    } catch (thrown) {
      setFailure(thrown instanceof Error ? thrown.message : String(thrown))
    } finally {
      setBusy(false)
    }
  }, [busy, closeConfirmation, data.seq, fail, inputActions, layout, resend])

  const runRetract = useCallback(async (restore: boolean) => {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    closeConfirmation()
    try {
      const result = await retract(data.seq, layout.images, restore)
      if (!result.ok) {
        // The message is still in the conversation, so the composer must keep
        // exactly what the user had; the Host's reason is all that is new.
        setFailure(fail(result))
        return
      }
      // The log now says the message is gone and this plugin cannot put it back:
      // the refill is the only way to edit or resend that text.
      //
      // Focus comes FIRST, and the order is not cosmetic: `SessionInput.focus()`
      // is Lexical's own focus, which restores the caret the composer last held
      // — position 0 for the draft that was just submitted. Focusing after the
      // refill therefore dragged the caret back to the start; focusing before it
      // lets `setDraft` do what it documents (its `root.selectEnd()`), so the
      // caret lands at the end of the restored text and the next keystroke
      // continues the message.
      focusComposer()
      inputActions.setDraft(layout.text)
      if (result.draftIds.length > 0 && !inputActions.addAttachments(result.draftIds)) {
        setFailure(t('error.attachment'))
      }
    } catch (thrown) {
      setFailure(thrown instanceof Error ? thrown.message : String(thrown))
    } finally {
      setBusy(false)
    }
  }, [busy, closeConfirmation, data.seq, fail, focusComposer, inputActions, layout, retract, t])

  const runRestore = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    closeConfirmation()
    try {
      const outcome = await restoreFiles(data.seq)
      if (!outcome.ok) {
        setFailure(fail(outcome))
        return
      }
      const counts: RestoreCounts = {
        restored: outcome.restored, removed: outcome.removed, skipped: outcome.skipped,
      }
      setRestored(counts)
      if (restoredTimer.current !== null) window.clearTimeout(restoredTimer.current)
      // Same behaviour as the copy confirmation: report it briefly and take the
      // line away, because it describes one finished click, not row state.
      restoredTimer.current = window.setTimeout(() => {
        restoredTimer.current = null
        setRestored(undefined)
      }, 4000)
    } catch (thrown) {
      setFailure(thrown instanceof Error ? thrown.message : String(thrown))
    } finally {
      setBusy(false)
    }
  }, [busy, closeConfirmation, data.seq, fail, restoreFiles])

  const requestRetry = useCallback(() => {
    if (busy || !canAct) return
    const later = laterTurns(data.seq)
    // A Turn that changed files asks first even when it is the newest one: "undo
    // what the agent just did" is exactly a last message, so keying the
    // confirmation off `later` alone would hide the file choice where it matters
    // most.
    const files = changedFiles(data.seq)
    if (later === 0 && !files) {
      void runRetry()
      return
    }
    setDropCount(later)
    setHasFiles(files)
    setConfirming('retry')
  }, [busy, canAct, changedFiles, data.seq, laterTurns, runRetry])

  const requestRetract = useCallback(() => {
    if (busy || !canAct) return
    // Always asks: a retraction is permanent, so even the newest message — where
    // there is no later Turn to lose — is a decision the user has to make twice.
    setDropCount(laterTurns(data.seq))
    setHasFiles(changedFiles(data.seq))
    setConfirming('retract')
  }, [busy, canAct, changedFiles, data.seq, laterTurns])

  const copy = useCallback(async () => {
    if (parts.text === '' || copied) return
    const ok = await copyText(parts.text)
    if (!ok) return
    setCopied(true)
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null
      setCopied(false)
    }, 1000)
  }, [copied, parts.text])

  const confirmation = confirming === 'retry'
    ? dropCount === undefined
      ? t('confirm.retryUnknown')
      // Nothing after it: the count would read "0 turns", so say what actually
      // happens instead of naming a number that is not there.
      : dropCount === 0 ? t('confirm.retryLatest') : t('confirm.retryText', { count: dropCount })
    : dropCount === undefined
      ? t('confirm.retractUnknown')
      : dropCount === 0 ? t('confirm.retractLatest') : t('confirm.retractText', { count: dropCount })

  const retryTitle = running
    ? t('action.running')
    : actionable ? t('action.retryHint') : t('action.unsupported')
  const retractTitle = running
    ? t('action.running')
    : actionable ? t('action.retractHint') : t('action.unsupported')
  const copyTitle = parts.text === ''
    ? t('action.copyEmpty')
    : copied ? t('action.copied') : t('action.copy')

  // A retracted message is not in the conversation any more, so nothing of it is
  // rendered: the empty div is only the anchor the effects above need to find
  // the flow and the Turns they have to hide. Keeping the bubble (even dimmed)
  // made a retraction read as an ordinary second send, which is the one thing
  // these actions exist to avoid.
  if (hidden) return <div ref={rowRef} />

  return (
    <div className="dsh-redo-row" ref={rowRef}>
      <div className="dsh-redo-content">
        {renderFactorySlot('conversation.chat.user.content', { content, loadImage, facts, interactive: true })}
      </div>
      <div className="dsh-redo-meta">
        {typeof data.time === 'number'
          ? <span className="dsh-redo-time">{clockLabel(data.time, localeId)}</span>
          : null}
        <button
          type="button"
          className="dsh-redo-action"
          aria-label={copyTitle}
          title={copyTitle}
          disabled={parts.text === ''}
          aria-disabled={parts.text === '' ? true : undefined}
          data-unavailable={parts.text === '' ? true : undefined}
          onClick={(event) => {
            event.stopPropagation()
            void copy()
          }}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </button>
        <button
          type="button"
          className="dsh-redo-action"
          aria-label={t('action.retry')}
          title={retryTitle}
          disabled={!canAct}
          aria-disabled={canAct ? undefined : true}
          data-unavailable={canAct ? undefined : true}
          data-busy={busy ? true : undefined}
          onClick={(event) => {
            event.stopPropagation()
            requestRetry()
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
        </button>
        <button
          type="button"
          className="dsh-redo-action"
          aria-label={t('action.retract')}
          title={retractTitle}
          disabled={!canAct}
          aria-disabled={canAct ? undefined : true}
          data-unavailable={canAct ? undefined : true}
          data-busy={busy ? true : undefined}
          onClick={(event) => {
            event.stopPropagation()
            requestRetract()
          }}
        >
          <RetractIcon />
        </button>
      </div>
      {confirming === undefined
        ? null
        : (
          <div
            className="dsh-redo-confirm"
            role="group"
            aria-label={confirming === 'retry' ? t('confirm.retryTitle') : t('confirm.retractTitle')}
          >
            <span className="dsh-redo-confirm-text">
              {confirmation}
              {hasFiles
                ? <span className="dsh-redo-confirm-note">{t('restore.files')}</span>
                : null}
              {hasFiles
                ? <span className="dsh-redo-confirm-note">{t('restore.shellNote')}</span>
                : null}
              {confirming === 'retract' && composerOccupied
                ? <span className="dsh-redo-confirm-note">{t('confirm.retractReplace')}</span>
                : null}
            </span>
            <button
              type="button"
              className="dsh-redo-button dsh-redo-small"
              onClick={closeConfirmation}
            >
              {t('confirm.cancel')}
            </button>
            <button
              type="button"
              className="dsh-redo-button dsh-redo-small"
              disabled={busy}
              onClick={() => { void (confirming === 'retry' ? runRetry(false) : runRetract(false)) }}
            >
              {confirming === 'retry' ? t('confirm.retryOnly') : t('confirm.retractOnly')}
            </button>
            {!hasFiles
              ? null
              : (
                <>
                  <button
                    type="button"
                    className="dsh-redo-button dsh-redo-small"
                    disabled={busy}
                    onClick={() => { void runRestore() }}
                  >
                    {t('restore.onlyFiles')}
                  </button>
                  <button
                    type="button"
                    className="dsh-redo-button dsh-redo-small dsh-redo-danger"
                    disabled={busy}
                    onClick={() => { void (confirming === 'retry' ? runRetry(true) : runRetract(true)) }}
                  >
                    {confirming === 'retry' ? t('confirm.retryAndRestore') : t('confirm.retractAndRestore')}
                  </button>
                </>
              )}
          </div>
        )}
      {restored === undefined
        ? null
        : (
          <div className="dsh-redo-inline-result" role="status">
            {t('restore.result', {
              restored: restored.restored, removed: restored.removed, skipped: restored.skipped,
            })}
          </div>
        )}
      {failure === undefined ? null : <div className="dsh-redo-inline-error" role="alert">{failure}</div>}
    </div>
  )
}

/** Plugin-owned stylesheet: the replaced row owns its own layout. */
const CSS = `
[data-dsh-redo-hidden] { display: none !important; }
.dsh-redo-row { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; min-width: 0; }
.dsh-redo-content { display: flex; flex-direction: column; align-items: flex-end; width: 100%; min-width: 0; }
.dsh-redo-meta {
  display: flex; align-items: center; gap: 8px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
}
.dsh-redo-time {
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: var(--dsw-alias-label-tertiary); white-space: nowrap; padding-right: 12px;
}
.dsh-redo-action {
  display: inline-flex; align-items: center; justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px; border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
  transition: background .1s ease, color .1s ease;
}
.dsh-redo-action svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}
.dsh-redo-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.dsh-redo-action[data-unavailable] { cursor: not-allowed; opacity: .4; }
.dsh-redo-action[data-unavailable]:hover { color: var(--dsw-alias-label-tertiary); background: transparent; }
.dsh-redo-action[data-busy] { opacity: .55; cursor: progress; }
.dsh-redo-inline-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.dsh-redo-inline-result { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-redo-confirm {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary);
}
.dsh-redo-confirm-text { min-width: 0; }
.dsh-redo-confirm-note { display: block; color: var(--dsw-alias-label-tertiary); }
@media (hover: hover) {
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]) .dsh-redo-row .dsh-redo-meta {
    opacity: 0; transition: opacity 80ms;
  }
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]):hover .dsh-redo-row .dsh-redo-meta,
  [data-chat-flow-kind=user]:has(~ [data-chat-flow-kind=user]):focus-within .dsh-redo-row .dsh-redo-meta {
    opacity: 1;
  }
}
.dsh-redo-button {
  height: 30px; padding: 0 14px; border-radius: var(--dsw-radius-md); cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px;
}
.dsh-redo-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3); }
.dsh-redo-button:disabled { opacity: .5; cursor: not-allowed; }
.dsh-redo-small { height: 26px; padding: 0 10px; font-size: 12px; }
.dsh-redo-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-redo-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent);
}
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
 * shipped queue dock takes to the same object. Only `focus` is named here, so a
 * wider upstream facade cannot leak into this plugin's call sites.
 */
interface ConversationInputFace {
  readonly input: {
    for(actx: Context): { focus(): void }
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
    let events = 0
    for (const entry of binding.eventSource.getSnapshot().entries) if (entry.type === 'event') events += 1
    // A Session with no loaded events has nothing to assemble yet; only a
    // window that holds events while the view holds none is a broken read.
    if (events === 0) return
    ASSEMBLY_WARNED.add(id)
    console.warn(
      `[dsh-redo] session ${id}: the chat Conversation is not assembled (${events} loaded events, no nodes),`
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
      if (snapshot === undefined || snapshot.nodes.size === 0) {
        clear()
        warnUnassembled(id)
        return keys
      }
      const revision = rangeFeed(id).revision()
      if (snapshot === previous && revision === previousRevision) return keys
      const next: string[] = []
      for (const value of snapshot.nodes.values()) {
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

  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'user',
    // The shipped cell registers at the default rank 0; a lower rank replaces
    // this one cell without touching any other renderer.
    priority: -10,
    locale: NS,
    inject: (sessionId: string): RedoInjected => ({
      sessionId: sessionId as SessionId,
      // Read per occurrence so a language change updates the clock without a reload.
      localeId: ctx.locale.getLocale().active,
      subscribeRunning: runningSource(sessionId).subscribe,
      isRunning: runningSource(sessionId).isRunning,
      subscribeSuperseded: rangeFeed(sessionId).subscribe,
      supersededRevision: rangeFeed(sessionId).revision,
      isHidden: (seq) => isSupersededSeq(sessionId, seq),
      shadowedCommandKeys: shadowedCommandKeys(sessionId),
      hiddenTurns: hiddenTurns(sessionId),
      focusComposer: () => { focusComposer(sessionId) },
      laterTurns: (target) => {
        // An unbound Session cannot say what follows the message. `undefined`
        // makes the UI ask first, which is the safe answer for a permanent
        // retraction; reporting zero would let it skip the confirmation.
        if (clientSessions(ctx).binding(sessionId as SessionId) === undefined) return undefined
        return countLaterTurns(windowEvents(sessionId), target)
      },
      changedFiles: (target) => turnChangedFiles(windowEvents(sessionId), target),
      retract: async (target, images, restore) => {
        if (isSupersededSeq(sessionId, target)) return { ok: false, code: 'superseded' }
        const binding = clientSessions(ctx).binding(sessionId as SessionId)
        if (binding === undefined) return { ok: false, code: 'not-open' }
        const session = binding.session
        // The row disables redo while generating; this guard covers a race with
        // another client. A retraction mid-turn would rewrite the turn in flight.
        if (session.getSnapshot().running) return { ok: false, code: 'running' }
        // Stored images are read back as bytes BEFORE the command: the
        // retraction is permanent, so an image that can no longer be read has to
        // stop the click while the message is still in the conversation.
        const files: File[] = []
        for (const [index, image] of images.entries()) {
          const stored = await session.readAttachment(image)
          if (!stored.ok) return { ok: false, code: 'attachment' }
          files.push(draftFile(stored.value.data, image, target, index))
        }
        // The Host performs and awaits the retraction itself, so this verdict IS
        // the retraction: the full acknowledgment is read, not just "the
        // command matched", because a refused click must refill nothing.
        const { verdict } = await executeRedo(
          sessionId as SessionId,
          restore ? `/redo ${String(target)} files` : `/redo ${String(target)}`,
        )
        if (!verdict.ok) return verdict
        // Drafts come last, and only now: minting them before the verdict would
        // strand an upload for a message that never left the log.
        const drafts = files.length === 0
          ? []
          : conversationDrafts(ctx).createDrafts(sessionId as SessionId, files, true)
        return { ok: true, draftIds: drafts.map(draft => draft.id) }
      },
      resend: async (target, parts, restore) => {
        if (isSupersededSeq(sessionId, target)) return { ok: false, code: 'superseded' }
        const binding = clientSessions(ctx).binding(sessionId as SessionId)
        if (binding === undefined) return { ok: false, code: 'not-open' }
        const session = binding.session
        // The row disables redo while generating; this guard covers a race with
        // another client. Stopping the answer is the user's own decision, and a
        // prompt sent mid-turn would surface in the composer queue.
        if (session.getSnapshot().running) return { ok: false, code: 'running' }
        // Stored images travel as bytes; the Host admits them into fresh durable
        // refs. A file part cannot ride this path (it needs a receipt from a new
        // upload). Each image is read exactly once: a retraction takes the only
        // copy of what the message carried, so the bytes have to be in hand
        // before it runs, and the send reuses them.
        const wire: unknown[] = []
        const images: { readonly attachment: ImageAttachmentRef; readonly bytes: StoredBytes }[] = []
        for (const part of parts) {
          if (part.type === 'text') {
            wire.push({ type: 'text', text: part.text })
            continue
          }
          const stored = await session.readAttachment(part.attachment)
          if (!stored.ok) return { ok: false, code: 'attachment' }
          images.push({ attachment: part.attachment, bytes: stored.value.data })
          wire.push({
            type: 'image',
            mediaType: part.attachment.mediaType,
            data: toBase64(stored.value.data),
            ...part.attachment.name === undefined ? {} : { name: part.attachment.name },
          })
        }
        // Without a file restore the prompt itself carries the rewind: one turn,
        // no extra round-trip. A fresh id per attempt, because the Host
        // de-duplicates a repeated rpcId and a second redo must not reuse it.
        const requestId = restore
          ? undefined
          : `${REDO_PREFIX}${String(target)}:${uuid()}` as unknown as PromptRequestId
        if (restore) {
          // With one, the strict restore and the retraction happen first, in the
          // single place that implements them. A refusal leaves the
          // conversation and the composer exactly as they were, and sends
          // nothing — which is what the old `files:` request id silently failed
          // to do.
          const { verdict } = await executeRedo(sessionId as SessionId, `/redo ${String(target)} files`)
          if (!verdict.ok) return verdict
        }
        const result = await session.prompt(wire as unknown as PromptParts, 'queue', undefined, requestId)
        if (result.ok) return { ok: true }
        if (!restore) return { ok: false, code: 'rejected', message: result.error.message }
        // The message is already out of the log by now, so the content must not
        // leave with the failed send: it goes back to the composer as drafts.
        const drafts = images.length === 0
          ? []
          : conversationDrafts(ctx).createDrafts(
            sessionId as SessionId,
            images.map((image, index) => draftFile(image.bytes, image.attachment, target, index)),
            true,
          )
        return {
          ok: false,
          code: 'rejected',
          message: result.error.message,
          draftIds: drafts.map(draft => draft.id),
        }
      },
      restoreFiles: async (target) => {
        // Pass the Host's own verdict through: the handler distinguishes "this
        // Turn changed no files" from "that command is not registered", and
        // flattening both into 'command' told the user the plugin was not loaded
        // while it was running.
        const { verdict, text } = await executeRedo(sessionId as SessionId, `/redo ${String(target)} restore`)
        if (!verdict.ok) return { ok: false, code: verdict.code, message: verdict.message }
        // The counts only exist in the handler's own line, so an unreadable one
        // is reported rather than rendered as a row of zeros.
        const counts = parseRestoreSummary(text)
        if (counts === undefined) return { ok: false, code: 'rejected', message: text }
        return { ok: true, restored: counts.restored, removed: counts.removed, skipped: counts.skipped }
      },
    }),
  }, RedoUserMessage))
}

export type { RedoKey }
export { RedoUserMessage }
