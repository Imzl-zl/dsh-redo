/**
 * Which command cards a rewind must take off the screen.
 *
 * Chat pairs command/run and command/done by commandId. Several calls may name
 * the same target, and even a failed retry may have written its replacement.
 * Keep each card until its own successful outcome can be identified.
 *
 * @module dsh-redo/client/command-cards
 */

import type { CommandNode } from '@deepseek-ai/dsh-client-ui-chat/client'

import { parseRedoCommand, parseRestoreSummary } from '../protocol.ts'

/** One `command` node's facts, as the Chat target publishes them. */
export interface CommandCardLike {
  /** Whether this node is a command card at all. */
  readonly kind: string
  /** CommandNode for a command, another renderer's payload otherwise. */
  readonly data: unknown
}

/**
 * The DOM key suffix for one command card.
 *
 * The Chat flow prefixes `command<id>` with a scope such as `7:` in
 * `data-chat-node-key`. The caller matches the suffix.
 *
 * @param commandId - the card's command id.
 * @returns the key suffix to hide.
 */
export function commandCardKey(commandId: string): string {
  return `command${commandId}`
}

/**
 * Identify a settled plugin call whose result is already reflected in the UI.
 *
 * @param card - one assembled conversation node.
 * @param ownsRewind - whether this outcome points to a replacement starting at the target.
 * @returns the card's key suffix to hide, or undefined to leave it alone.
 */
export function hideCommandCard(
  card: CommandCardLike,
  ownsRewind: (target: number, sourceEventSeq: number) => boolean,
): string | undefined {
  if (card.kind !== 'command') return undefined
  const data = card.data as Partial<CommandNode> | null
  if (data?.name !== 'redo' || typeof data.commandId !== 'string' || !data.commandId) return undefined
  const { seq, args, outcome } = data
  if (outcome?.kind !== 'success' || typeof args !== 'string') return undefined
  const command = parseRedoCommand(args)
  if (command === undefined || seq === undefined || !Number.isSafeInteger(seq) || command.target >= seq) return undefined
  const { sourceEventSeq, text } = outcome
  if (command.kind === 'files') {
    // A restore has no surface replacement. The dock shows its structured counts.
    if (sourceEventSeq !== undefined || typeof text !== 'string') return undefined
    return parseRestoreSummary(text) === undefined ? undefined : commandCardKey(data.commandId)
  }
  if (sourceEventSeq === undefined || sourceEventSeq <= seq) return undefined
  return ownsRewind(command.target, sourceEventSeq) ? commandCardKey(data.commandId) : undefined
}
