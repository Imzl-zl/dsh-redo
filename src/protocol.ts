/**
 * The few literals both halves must agree on.
 *
 * The host half and the browser half are one package, but they are bundled
 * separately and never share a value at runtime: the host writes a cancel
 * reason into the session log, the client reads it back out of its event
 * window, and the command result text is the only channel a file restore can
 * report its counts through. Anything that has to match across that seam lives
 * here exactly once, so a rename cannot leave one half reading a value the
 * other no longer writes.
 *
 * Nothing in this module may import a Node built-in or a host package: the
 * browser bundle includes it.
 *
 * @module dsh-redo/protocol
 */

/**
 * Cancel cause that closes a retraction turn.
 *
 * A retraction is one turn the loop opens, whose only append is the surface
 * replacement; the turn is then cancelled on purpose so the loop never reaches
 * a model request. The cause is durable — `turn/end` records it as
 * `{ kind: 'aborted', reason: { kind: 'hook', reason: RETRACT_HOOK } }` — which
 * is what lets the client hide a retraction turn that failed before it could
 * write its replacement, and tell an ordinary user-stop apart from it.
 */
export const RETRACT_HOOK = 'dsh-redo/retract'

/**
 * The result text of a retry that rewound the conversation but never admitted
 * the new message.
 *
 * The Host writes it and the client matches it exactly, so the panel can hand the
 * original text back instead of pretending the regeneration happened. It is a
 * whole-line constant rather than a substring on purpose: a translated or
 * user-visible sentence must never be able to trigger the recovery path.
 */
export const RETRY_NOT_ADMITTED
  = 'redo: retry committed but the new message was not admitted; the original content is still in the session log'

/**
 * Whether a command result says the retry rewound but did not send.
 * @param text - a command result's text, verbatim.
 * @returns true for exactly that outcome.
 */
export function retryCommittedButNotSent(text: string | undefined): boolean {
  return text === RETRY_NOT_ADMITTED
}

/** The counts one restore reports, in the order the summary prints them. */
export interface RestoreCounts {
  /** Paths rewritten with their captured bytes. */
  readonly restored: number
  /** Paths deleted because a Turn created them. */
  readonly removed: number
  /** Paths left as they are, for any reason the report names. */
  readonly skipped: number
}

/**
 * Render the one line every restore result starts with.
 *
 * The command result carries only `text`, so this line is the contract between
 * the handler that knows the outcome and the row that shows it. Details (skip
 * reasons, failures) are appended after it, which keeps the counts parseable
 * while still letting the user read why.
 *
 * @param counts - what the restore did.
 * @returns the stable summary line.
 */
export function formatRestoreSummary(counts: RestoreCounts): string {
  return `redo: restored ${String(counts.restored)}, removed ${String(counts.removed)}, skipped ${String(counts.skipped)}`
}

/**
 * Read the counts back out of a restore summary.
 * @param text - a command result's text, verbatim.
 * @returns the counts, or undefined for any text this plugin did not produce.
 */
export function parseRestoreSummary(text: string | undefined): RestoreCounts | undefined {
  if (text === undefined) return undefined
  const match = /^redo: restored (\d+), removed (\d+), skipped (\d+)/u.exec(text)
  if (match === null) return undefined
  return { restored: Number(match[1]), removed: Number(match[2]), skipped: Number(match[3]) }
}
/**
 * Read the trailing detail a restore appended after its counts.
 *
 * A loose restore may succeed partially, or over a range it can prove only
 * partly; the handler says so after the stable summary line. The counts stay
 * parseable, and the detail must reach the user instead of being dropped by the
 * client's own formatting.
 *
 * @param text - a command result's text, verbatim.
 * @returns the detail without its separator, or undefined when there is none.
 */
export function restoreDetail(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const match = /^redo: restored \d+, removed \d+, skipped \d+(.*)$/u.exec(text)
  if (match === null) return undefined
  const detail = (match[1] ?? '').replace(/^[;\s]+/u, '').trim()
  return detail === '' ? undefined : detail
}