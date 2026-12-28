/**
 * Command grammar and result conventions shared by the Host and browser.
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

export const REDO_ARGUMENTS = '<message seq> [files|restore|retry|retry-files]'

/** What one `/redo` argument asked for. */
export type RedoCommand =
  | { readonly kind: 'retract'; readonly target: number; readonly restore: boolean }
  | { readonly kind: 'files'; readonly target: number }
  | { readonly kind: 'retry'; readonly target: number; readonly restore: boolean }

/** Parse the `/redo` argument string recorded by the command executor. */
export function parseRedoCommand(rawInput: string): RedoCommand | undefined {
  const match = /^(\d+)(?:\s+(files|restore|retry|retry-files))?$/u.exec(rawInput.trim())
  if (match === null) return undefined
  const target = Number(match[1])
  if (!Number.isSafeInteger(target)) return undefined
  if (match[2] === 'restore') return { kind: 'files', target }
  if (match[2] === 'retry') return { kind: 'retry', target, restore: false }
  if (match[2] === 'retry-files') return { kind: 'retry', target, restore: true }
  return { kind: 'retract', target, restore: match[2] === 'files' }
}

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

/** Structured sub-reason inside an `incomplete-range` Host refusal. */
export type IncompleteRangeReason =
  | 'opaque-tool'
  | 'late-writes'
  | 'unobserved'
  | 'self-restored'
  | 'pre-coverage'
  | 'swept'
  | 'missing-index'
  | 'corrupt'
  | 'other'

/** Structured classification of a known Host refusal text. */
export type HostRefusal =
  | { readonly kind: 'retry-not-admitted' }
  | {
      readonly kind: 'incomplete-range'
      readonly turn: number
      readonly reason: IncompleteRangeReason
      readonly tools?: string
      readonly detail: string
    }
  | { readonly kind: 'no-snapshots'; readonly turn: number }
  | { readonly kind: 'swept'; readonly turn: number }
  | { readonly kind: 'corrupt'; readonly turn: number }
  | { readonly kind: 'partial-skip'; readonly skipped: number; readonly total: number; readonly detail: string }
  | { readonly kind: 'store-readonly'; readonly reason: 'held' | 'unavailable' | 'disabled'; readonly detail?: string }
  | { readonly kind: 'busy-or-raced'; readonly reason: 'busy' | 'running' | 'queued' | 'raced' }

/** Classify the parenthesised detail inside `cannot prove a complete file snapshot range`. */
function classifyIncompleteDetail(detail: string): { readonly reason: IncompleteRangeReason; readonly tools?: string } {
  const opaque = /^turn \d+ ran (.+?), whose file changes this store cannot see/u.exec(detail)
  if (opaque !== null && opaque[1] !== undefined) return { reason: 'opaque-tool', tools: opaque[1] }
  if (/^turn \d+ was written to after it closed/u.test(detail)) return { reason: 'late-writes' }
  if (/^turn \d+ was not observed from its start/u.test(detail)) return { reason: 'unobserved' }
  if (/^turn \d+ had its files restored by this plugin/u.test(detail)) return { reason: 'self-restored' }
  if (/^turn \d+ was recorded before this plugin tracked/u.test(detail)) return { reason: 'pre-coverage' }
  if (/^turns before \d+ were reclaimed by retention/u.test(detail)) return { reason: 'swept' }
  if (/^turn \d+ has no index\b/u.test(detail)) return { reason: 'missing-index' }
  if (/is unreadable$/u.test(detail)) return { reason: 'corrupt' }
  return { reason: 'other' }
}

/**
 * Parse a Host refusal `CommandResult.text` into a structured {@link HostRefusal}.
 *
 * The Host keeps readable English text for logs, CLI output, and tests; the
 * browser maps recognized patterns through its own locale dictionary and passes
 * unknown messages through verbatim so no diagnostic is ever swallowed.
 *
 * @param text - a command result's text, verbatim.
 * @returns the parsed refusal, or undefined for any unrecognized text.
 */
export function parseHostRefusal(text: string | undefined): HostRefusal | undefined {
  if (text === undefined || text === '') return undefined
  if (text === RETRY_NOT_ADMITTED) return { kind: 'retry-not-admitted' }

  const incomplete = /^redo: cannot prove a complete file snapshot range for turn (\d+) \((.+)\); the conversation was left unchanged/u.exec(text)
  if (incomplete !== null && incomplete[1] !== undefined && incomplete[2] !== undefined) {
    const detail = incomplete[2]
    const classified = classifyIncompleteDetail(detail)
    return {
      kind: 'incomplete-range',
      turn: Number(incomplete[1]),
      reason: classified.reason,
      ...classified.tools === undefined ? {} : { tools: classified.tools },
      detail,
    }
  }

  const noSnapshots = /^redo: turn (\d+) has no file snapshots\b/u.exec(text)
  if (noSnapshots !== null && noSnapshots[1] !== undefined) {
    return { kind: 'no-snapshots', turn: Number(noSnapshots[1]) }
  }

  const swept = /^redo: the file snapshots for turn (\d+) were reclaimed by retention\b/u.exec(text)
  if (swept !== null && swept[1] !== undefined) {
    return { kind: 'swept', turn: Number(swept[1]) }
  }

  const corrupt = /^redo: the file snapshots for turn (\d+) are unreadable\b/u.exec(text)
  if (corrupt !== null && corrupt[1] !== undefined) {
    return { kind: 'corrupt', turn: Number(corrupt[1]) }
  }

  const partialSkip = /^redo: cannot restore (\d+) of (\d+) files \((.+)\); the conversation was left unchanged/u.exec(text)
  if (partialSkip !== null && partialSkip[1] !== undefined && partialSkip[2] !== undefined && partialSkip[3] !== undefined) {
    return {
      kind: 'partial-skip',
      skipped: Number(partialSkip[1]),
      total: Number(partialSkip[2]),
      detail: partialSkip[3],
    }
  }

  const held = /^redo: the snapshot store is owned by another Host process \((.+)\);/u.exec(text)
  if (held !== null && held[1] !== undefined) {
    return { kind: 'store-readonly', reason: 'held', detail: held[1] }
  }

  const unexclusive = /^redo: file snapshots cannot be made exclusive in this process \((.+)\);/u.exec(text)
  if (unexclusive !== null && unexclusive[1] !== undefined) {
    return { kind: 'store-readonly', reason: 'unavailable', detail: unexclusive[1] }
  }

  if (/^redo: file snapshots are unavailable\b/u.test(text)) {
    return { kind: 'store-readonly', reason: 'disabled' }
  }

  if (/^redo: another redo operation is already running\b/u.test(text)) {
    return { kind: 'busy-or-raced', reason: 'busy' }
  }

  if (/^redo: the session (?:is still answering|started answering|just started work)\b/u.test(text)) {
    return { kind: 'busy-or-raced', reason: 'running' }
  }

  if (/^redo: (?:another message is already queued|the session has queued steering|a message was queued|steering was queued)\b/u.test(text)) {
    return { kind: 'busy-or-raced', reason: 'queued' }
  }

  if (/^redo: (?:a new message was sent first|another turn started|this retraction no longer owns the session|the (?:retry|retraction) lost ownership of the session)\b/u.test(text)) {
    return { kind: 'busy-or-raced', reason: 'raced' }
  }

  return undefined
}
