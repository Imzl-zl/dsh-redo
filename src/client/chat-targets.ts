/**
 * Pure helpers for resolving durable user-message targets from a ChatSnapshot,
 * summarizing message content, and rebuilding stored images as owned `File`s.
 *
 * Zero React or DOM dependencies.
 *
 * @module dsh-redo/client/chat-targets
 */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'

import type { RedoTranslate } from './confirm-policy.ts'

/** Image media types the prompt/draft channel accepts. */
type ImageMediaType = ImageAttachmentRef['mediaType']

/**
 * Bytes read back from the attachment store.
 *
 * `draftFile` copies this view into a fresh `ArrayBuffer` before constructing a
 * `File`, so any `Uint8Array` (whether `ArrayBuffer`-backed or the wider
 * `ArrayBufferLike` signature published by `0.2.2-rc.5`) crosses the same
 * ownership boundary.
 */
export type StoredBytes = Uint8Array

/**
 * One durable human message a redo seat can act on.
 *
 * Built from the published Chat snapshot: the host classifies direct human
 * input (`kind: 'user'`) separately from `steering`, `context`, and
 * `turn-trigger` nodes, so this plugin never guesses from layout or text.
 */
export interface RedoTarget {
  /** Durable identity of the human message. */
  readonly messageId: string
  /** Session seq of its `user/message` event. */
  readonly seq: number
  /** The message's durable content blocks, in order. */
  readonly content: readonly unknown[]
}

/** What one durable message offers to the redo actions. */
export interface RedoLayout {
  /** Joined text of every text block, used to refill the composer. */
  readonly text: string
  /** Stored images in original order, each re-sendable by reading its bytes. */
  readonly images: readonly ImageAttachmentRef[]
  /** A file block is present: its receipt cannot be reused, so refuse instead of dropping it. */
  readonly blockedByFile: boolean
  /** An unknown block is present: refusing beats silently losing content. */
  readonly blockedByOther: boolean
}

/** Longest stored message text quoted back before truncation. */
const EXCERPT_LIMIT = 120

/**
 * Per-snapshot O(1) lookup index from durable `messageId` to {@link RedoTarget}.
 *
 * Weakly keyed on the host's immutable `ChatSnapshot`: every mounted
 * `RedoUserActions` instance shares one index build per publication, and old
 * snapshots are collected automatically.
 */
const TARGETS_BY_SNAPSHOT = new WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>()

/** Extract a {@link RedoTarget} from one Chat node, or undefined if not actionable. */
function targetFromNode(node: ChatNode | undefined): RedoTarget | undefined {
  if (node === undefined || node.kind !== 'user' || node.visibility === 'hidden') return undefined
  const data = node.data
  if (typeof data.messageId !== 'string' || !Number.isInteger(data.seq) || !Array.isArray(data.content)) return undefined
  return { messageId: data.messageId, seq: data.seq, content: data.content }
}

/**
 * Resolve one durable human message by its `messageId` in O(1) amortized time.
 *
 * Used by `RedoUserActions` (`conversation.chat.user-actions`), paired with
 * {@link sameTarget} so assistant streaming updates trigger 0 user-row rerenders.
 *
 * @param snapshot - the published Chat snapshot.
 * @param messageId - durable message id handed by the slot owner.
 * @returns the durable target, or undefined when hidden, synthetic, or absent.
 */
export function targetByMessageId(snapshot: ChatSnapshot, messageId: string): RedoTarget | undefined {
  let index = TARGETS_BY_SNAPSHOT.get(snapshot)
  if (index === undefined) {
    const map = new Map<string, RedoTarget>()
    for (const raw of snapshot.nodes.values()) {
      const target = targetFromNode(raw as ChatNode)
      if (target !== undefined) map.set(target.messageId, target)
    }
    TARGETS_BY_SNAPSHOT.set(snapshot, map)
    index = map
  }
  return index.get(messageId)
}

/**
 * Collect one Turn's direct human messages, in Chat render order.
 * @param snapshot - the published Chat snapshot.
 * @param turn - Turn number of the tail being rendered.
 * @returns durable human messages in render order.
 */
export function turnTargets(snapshot: ChatSnapshot, turn: number): readonly RedoTarget[] {
  const targets: RedoTarget[] = []
  for (const key of snapshot.locations.getTurn(turn)) {
    const target = targetFromNode(snapshot.nodes.get(key) as ChatNode | undefined)
    if (target !== undefined) targets.push(target)
  }
  return targets
}

/** Whether two optional targets describe the exact same durable message. */
export function sameTarget(left: RedoTarget | undefined, right: RedoTarget | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.messageId === right.messageId
    && left.seq === right.seq
    && left.content === right.content
}

/** Whether two target lists describe the exact same messages. */
export function sameTargets(left: readonly RedoTarget[], right: readonly RedoTarget[]): boolean {
  return left.length === right.length && left.every((target, index) => sameTarget(target, right[index]))
}

/**
 * Split durable content into the parts a redo can carry.
 * @param content - the message's durable content blocks.
 * @returns composer text, stored images, and refusal flags.
 */
export function redoLayout(content: readonly unknown[]): RedoLayout {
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
 * Readable one-line preview of a message's content.
 * @param text - joined text blocks of the message.
 * @param layout - image list for the image-only fallback.
 * @param t - locale translator.
 * @returns one-line excerpt capped at 120 chars.
 */
export function excerptText(
  text: string,
  layout: Pick<RedoLayout, 'images'>,
  t: RedoTranslate,
): string {
  const flat = text.trim().replaceAll(/\s+/gu, ' ')
  if (flat === '') return layout.images.length === 0 ? t('action.unsupported') : t('panel.images', { count: layout.images.length })
  return flat.length <= EXCERPT_LIMIT ? flat : `${flat.slice(0, EXCERPT_LIMIT - 1)}…`
}

/** File-name extension for one accepted image media type. */
function extensionOf(mediaType: ImageMediaType): string {
  if (mediaType === 'image/jpeg') return 'jpg'
  return mediaType.slice('image/'.length)
}

/**
 * Rebuild one stored image as a browser `File` backed by its own `ArrayBuffer`.
 * @param bytes - the stored image's bytes.
 * @param attachment - the reference they came from.
 * @param target - message seq being redone, used to name an unnamed image.
 * @param index - position within the message, used for the same name.
 * @returns the file to stage in the composer.
 */
export function draftFile(
  bytes: StoredBytes,
  attachment: ImageAttachmentRef,
  target: number,
  index: number,
): File {
  const owned = new Uint8Array(bytes.byteLength)
  owned.set(bytes)
  return new File(
    [owned],
    attachment.name ?? `redo-${String(target)}-${String(index)}.${extensionOf(attachment.mediaType)}`,
    { type: attachment.mediaType },
  )
}
