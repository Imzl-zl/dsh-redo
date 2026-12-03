/**
 * Which command cards a rewind must take off the screen.
 *
 * A slash command is a log-only event, so the card sits **outside** any replaced
 * surface interval — its own seq proves nothing about whether a rewind removed
 * it. What ties a card to a retraction is the message it acted on: the `/redo`
 * target, which becomes shadowed once the replacement lands.
 *
 * The file restore is the exception, and it is why this is not a one-line test:
 * `/redo <seq> restore` never rewrites the log, so its target is *not* shadowed
 * and the "was it retracted" rule would leave the card on screen forever, with
 * the handler's raw text (`redo: restored 1, removed 0, skipped 0`) as the visible
 * message. The row already reports that outcome inline, so the card is noise.
 *
 * Kept free of React and of the client Context so the rule is unit-testable.
 *
 * @module dsh-redo/client/command-cards
 */

/** One `command` node's facts, as the Chat target publishes them. */
export interface CommandCardLike {
  /** Whether this node is a command card at all. */
  readonly kind: string
  /** Node payload; `name`, `args`, and `commandId` are what this rule reads. */
  readonly data: unknown
}

/**
 * The DOM key suffix for one command card.
 *
 * The Chat flow renders a command row with `data-chat-node-key="command<id>"`,
 * so the caller hides it by suffix rather than by node identity.
 *
 * @param commandId - the card's command id.
 * @returns the key suffix to hide.
 */
export function commandCardKey(commandId: string): string {
  return `command${commandId}`
}

/**
 * Decide whether one command card belongs to a retraction that happened.
 *
 * @param card - one assembled conversation node.
 * @param isShadowed - whether a message seq was removed by a rewind.
 * @returns the card's key suffix to hide, or undefined to leave it alone.
 */
export function hideCommandCard(
  card: CommandCardLike,
  isShadowed: (seq: number) => boolean,
): string | undefined {
  if (card.kind !== 'command') return undefined
  const data = card.data as { name?: unknown; args?: unknown; commandId?: unknown } | null
  if (typeof data?.commandId !== 'string' || data.name !== 'redo') return undefined
  const args = String(data.args ?? '').trim()
  // A file restore is a client-initiated action with no log write behind it: no
  // interval can shadow it, and its raw handler text is plugin internals.
  if (args.endsWith(' restore')) return commandCardKey(data.commandId)
  // Everything else is meaningful only as the record of a retraction that
  // actually landed; an arm the user cancelled leaves its card in place.
  //
  // Digits only, on purpose: `Number('')` is 0 and `Number('0x10')` is 16, so a
  // malformed card would otherwise claim to have retracted a seq it never named
  // — and 0 is the protected session head.
  const first = args.split(/\s+/u)[0] ?? ''
  if (!/^\d+$/u.test(first)) return undefined
  const target = Number(first)
  if (!Number.isSafeInteger(target) || !isShadowed(target)) return undefined
  return commandCardKey(data.commandId)
}
