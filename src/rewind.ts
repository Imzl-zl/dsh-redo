/**
 * Rewind command parsing, surface validation/replacement, retry message
 * reconstruction, and per-Agent Operation lifecycle helpers.
 *
 * Keeps all pure/stateful rewind mechanics out of the Host composition root
 * (`src/index.ts`), preserving every append-only log and Turn-boundary
 * invariant: this module never opens a Turn and only appends its replacement
 * inside a step the loop already opened.
 *
 * @module dsh-redo/rewind
 */

import { randomUUID } from 'node:crypto'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'

import type { RestorePlan, RestoreReport, SkipReason, SkippedPath } from './restore.ts'

/**
 * Source kind of the sentinel that wakes the loop for one retraction.
 *
 * Private marker: no other producer emits it, nothing reads it, and the
 * sentinel is cancelled before it could be appended so it never reaches the
 * log or a provider.
 */
export const SENTINEL_KIND = 'redo-retract'

/** Request-id prefix of the message one Host-owned retry sends. */
export const RETRY_RPC_PREFIX = 'redo/retry:'

/** What the `/redo` command accepts. */
export const USAGE = '/redo <message seq> [files|restore|retry|retry-files]'

/** Where one operation is in its life, for the hooks that may observe it. */
export type OperationStage =
  /** The command is doing its read-only pass; no wake has been queued yet. */
  | 'preflight'
  /** A wake message is queued and waiting for the loop's own turn. */
  | 'queued'
  /** The loop opened the step this operation will write its replacement in. */
  | 'admitted'
  /** The outcome is known; no hook may enter the operation again. */
  | 'done'

/** One destructive operation's ownership of its agent. */
export interface Operation {
  /** Message id of the wake/retry message; also the operation's identity. */
  readonly id: string
  /** Session seq the operation was asked to undo. */
  readonly target: number
  /** Which command mode owns this slot. */
  readonly mode: 'retract' | 'restore' | 'retry'
  /** Pre-flighted file restore plan (strict modes), once computed. */
  plan: RestorePlan | undefined
  stage: OperationStage
  /** Turn the loop opened for this operation, once `agent/pre-step` admitted it. */
  turn: number | undefined
  /** Resolves when that Turn closed, whatever its outcome was. */
  readonly closed: Promise<void>
  /** Record that the Turn closed; idempotent. */
  readonly close: () => void
  /** Settles when the outcome is known, or when the command must give up on it. */
  readonly settled: Promise<CommandResult>
  /** Record the outcome once; a later call cannot change it. */
  readonly settle: (result: CommandResult) => void
  /** The recorded outcome, once there is one. */
  outcome: CommandResult | undefined
}

/** One pending rewind, recorded at `agent/pre-step` and consumed at `agent/request`. */
export type RedoPlan =
  | { readonly kind: 'retry'; readonly turn: number; readonly step: number; readonly operation: Operation }
  | { readonly kind: 'retract'; readonly turn: number; readonly step: number; readonly operation: Operation }

/** What one `/redo` argument asked for. */
export type RedoCommand =
  | { readonly kind: 'retract'; readonly target: number; readonly restore: boolean }
  | { readonly kind: 'files'; readonly target: number }
  | { readonly kind: 'retry'; readonly target: number; readonly restore: boolean }

/** What one range restore did, or why it refused. */
export type RestoreRun =
  | { readonly ok: true; readonly report: RestoreReport; readonly text: string }
  | { readonly ok: false; readonly text: string }

/** Why a target cannot be rewritten. */
export type Refusal = 'missing' | 'head' | 'not-user'

/** Host-facing text for one refusal, thrown into the turn. */
export const REFUSAL_THROWN: Record<Refusal, string> = {
  missing: 'is no longer part of the active context',
  head: 'is the protected session head',
  'not-user': 'is not a human user message',
}

/** Human-facing text for one refusal, returned as the command result. */
export const REFUSAL_SHOWN: Record<Refusal, string> = {
  missing: 'that message is no longer part of the conversation context',
  head: 'the first message of a session cannot be rewritten',
  'not-user': 'only a message you sent can be rewritten',
}

/** Short label for one restore skip reason, used in the command's own summary. */
const SKIP_LABEL: Record<SkipReason, string> = {
  masked: 'too large or not a regular file',
  symlink: 'symlink',
  'missing-copy': 'snapshot copy missing',
  'bad-copy': 'snapshot copy does not match its index',
  conflict: 'changed since the turn',
  'exec-host': 'on another execution host',
  failed: 'write failed',
}

/**
 * Start one operation and hand back the promise its command awaits.
 * @param mode - which destructive command this is.
 * @param target - seq of the message being retracted, retried, or restored.
 * @returns the operation, with its unique message id already minted.
 */
export function beginOperation(mode: Operation['mode'], target: number): Operation {
  let resolve: (result: CommandResult) => void = () => {}
  let closed: () => void = () => {}
  const closedPromise = new Promise<void>((settle) => { closed = settle })
  const operation: Operation = {
    id: randomUUID(),
    target,
    mode,
    plan: undefined,
    stage: 'preflight',
    turn: undefined,
    closed: closedPromise,
    close: () => { closed() },
    settled: new Promise<CommandResult>((settle) => { resolve = settle }),
    outcome: undefined,
    settle(result) {
      if (operation.outcome !== undefined) return
      operation.outcome = result
      resolve(result)
    },
  }
  return operation
}

/** Record one operation's terminal outcome once. */
export function finishOperation(operation: Operation, result: CommandResult): void {
  operation.stage = 'done'
  operation.settle(result)
}

/** Whether one claimed message is this plugin's own retraction sentinel. */
export function isInternalSentinel(message: { readonly source: unknown }): boolean {
  return (message.source as { kind?: unknown }).kind === SENTINEL_KIND
}

/** Build the private sentinel message that asks the loop for a retraction turn. */
export function sentinelMessage(id: string): UserMessage {
  return {
    id: id as never,
    role: 'user',
    content: [],
    source: { kind: SENTINEL_KIND } as unknown as UserMessage['source'],
  }
}

/** Explain why paths were left alone, grouped by reason. */
export function describeSkips(skipped: readonly SkippedPath[]): string {
  const counts = new Map<SkipReason, number>()
  for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1)
  const parts = [...counts].map(([reason, count]) => `${String(count)} × ${SKIP_LABEL[reason]}`)
  const failure = skipped.find(item => item.reason === 'failed' && item.detail !== undefined)
  return failure?.detail === undefined ? parts.join(', ') : `${parts.join(', ')} (${failure.detail})`
}

/**
 * The refusal a strict restore owes the user, or undefined when it can run.
 * @param plan - the pre-flighted restore.
 * @returns refusal text, or undefined when every path can be restored cleanly.
 */
export function strictRefusal(plan: RestorePlan): string | undefined {
  if (plan.integrity.kind !== 'complete') {
    return `redo: cannot prove a complete file snapshot range for turn ${String(plan.turn)}`
      + ` (${plan.integrity.detail}); the conversation was left unchanged and no file was written`
  }
  if (plan.skipped.length === 0) return undefined
  const total = plan.ready.length + plan.skipped.length
  return `redo: cannot restore ${String(plan.skipped.length)} of ${String(total)} files`
    + ` (${describeSkips(plan.skipped)}); the conversation was left unchanged and no file was written`
}

/** Whether one message id is on the conversation surface right now. */
export function isOnSurface(agent: Agent, messageId: string): boolean {
  for (const seq of agent.session.surface.nodes) {
    // oxlint-disable-next-line typescript/no-deprecated -- guarded legacy history read
    const event = agent.session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    if ((event.data as UserMessage).id === (messageId as never)) return true
  }
  return false
}

/** Whether `target` can be rewritten right now. */
export function refusalOf(agent: Agent, target: number): Refusal | undefined {
  const session = agent.session
  const nodes = [...session.surface.nodes]
  const start = nodes.indexOf(target as SessionSeq)
  if (start < 0) return 'missing'
  if (start === 0) return 'head'
  // oxlint-disable-next-line typescript/no-deprecated -- guarded legacy history read
  const event = session.eventAt(target as SessionSeq)
  if (event?.type !== 'user/message' || event.data.source.kind !== 'user') return 'not-user'
  return undefined
}

/**
 * Rewind the model context to `target` inside the loop's already-open step.
 * Appends an empty `system/message` surface replacement covering `target..tail`.
 */
export function rewind(agent: Agent, target: number, turn: number, step: number): SessionSeq {
  const why = refusalOf(agent, target)
  if (why !== undefined) throw new Error(`redo: message ${target} ${REFUSAL_THROWN[why]}`)
  const nodes = [...agent.session.surface.nodes]
  const shadowed = nodes.slice(nodes.indexOf(target as SessionSeq))
  return agent.session.append('system/message', {
    turn,
    step,
    message: {
      id: randomUUID() as never,
      role: 'system',
      source: { kind: 'system-prompt' },
      content: [],
    },
  }, {
    surfaceOp: { op: 'replace', startSeq: shadowed[0] as SessionSeq, endSeq: shadowed[shadowed.length - 1] as SessionSeq },
    sourceEventSeqs: shadowed,
  }).seq
}

/** Parse the `/redo` argument string. */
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

/** Build the durable user message one retry enqueues directly from the Session log. */
export function retryMessageFor(agent: Agent, target: number, id: string): UserMessage | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- guarded legacy history read
  const event = agent.session.eventAt(target as SessionSeq)
  if (event === undefined || event.type !== 'user/message') return undefined
  const original = event.data as UserMessage
  if (!Array.isArray(original.content) || original.content.length === 0) return undefined
  return {
    ...original,
    id: id as never,
    source: {
      kind: 'user',
      rpcId: `${RETRY_RPC_PREFIX}${String(target)}:${id}`,
    } as unknown as UserMessage['source'],
  }
}

/** Resolve the Turn a message seq belongs to from the Session log. */
export function turnOf(agent: Agent, target: number): number | undefined {
  let turn: number | undefined
  for (const event of agent.session.snapshotEvents()) {
    if (event.seq > target) break
    if (event.type === 'turn/start') turn = event.data.turn
  }
  return turn
}

/** The newest Turn the Session log has closed. */
export function lastClosedTurn(agent: Agent): number | undefined {
  let turn: number | undefined
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'turn/end') turn = event.data.turn
  }
  return turn
}

/**
 * Re-check every precondition after the read-only pre-flight await before
 * queueing a wake/retry message.
 */
export function staleReason(
  agent: Agent,
  operation: Operation,
  operations: WeakMap<Agent, Operation>,
  disposed: WeakSet<Agent>,
): string | undefined {
  if (operations.get(agent) !== operation) {
    return 'redo: this retraction no longer owns the session; nothing was retracted'
  }
  if (disposed.has(agent)) {
    return 'redo: the session closed before the retraction ran; nothing was retracted'
  }
  const why = refusalOf(agent, operation.target)
  if (why !== undefined) return `redo: ${REFUSAL_SHOWN[why]}`
  if (agent.status !== 'idle') {
    return 'redo: the session started answering before the retraction could run; nothing was retracted'
  }
  if (agent.inbox.nextTurn.length > 0) {
    return 'redo: a message was queued while the retraction was being prepared; nothing was retracted'
  }
  if (agent.inbox.nextStep.length > 0) {
    return 'redo: steering was queued while the retraction was being prepared; nothing was retracted'
  }
  return undefined
}

/**
 * Wait for this operation's own Turn boundary (or outcome/disposal), followed
 * by a bounded one-macrotask drain so the driver can retire cleanly without
 * ever waiting on an unrelated later Turn.
 */
export async function settleOnOwnTurn(agent: Agent, operation: Operation): Promise<void> {
  await Promise.race([operation.settled, operation.closed])
  await Promise.race([
    agent.whenIdle().catch(() => {}),
    new Promise<void>((resolve) => { setTimeout(resolve, 0) }),
  ])
}
