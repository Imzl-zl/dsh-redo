/**
 * dsh-redo — host half.
 *
 * Rewrites the model context in place from a chosen user message. Two entry
 * points feed it, and both end in the same append:
 *
 * - **Retract.** The client calls the `/redo <seq>` command. The command queues
 *   one private *sentinel* message through the loop's own driver, waits for the
 *   turn the loop opens for it, and writes the replacement from inside that
 *   turn's request hook — then cancels the turn so no model request is made.
 *   Nothing reaches the log except the replacement, and the retraction is
 *   durable the moment the command returns.
 * - **Retry.** The same command, in its `retry` / `retry-files` mode: the Host
 *   reads the target's own durable content back out of the log, queues **that**
 *   as the new message, writes the replacement from the request hook, and then
 *   lets the turn finish — so the regeneration is one ordinary model request and
 *   nothing at all travels from the browser.
 *
 * The session is append-only, so nothing is deleted — one surface replacement
 * shadows the old message and everything the turns after it produced, and the
 * replacement node projects to no model message.
 *
 * **This plugin never opens a turn.** Turn numbers belong to the loop: it seeds
 * its counter from the log once, when the agent is created
 * (`agent-loop/src/index.ts:569`), then increments it privately
 * (`agent.ts:329`). A turn appended from here would not advance that counter, so
 * the loop's next turn reused the same number and the next history load refused
 * the whole session with `turn/start does not open the expected turn`. Both
 * entry points therefore write inside a turn **the loop already opened**:
 * `agent/request` runs after `step/start` and before the request is built, which
 * is the only public place where a message-producing event may legally be
 * appended with the step's coordinates.
 *
 * A retraction therefore *asks the loop for a turn* instead of writing one:
 *
 * 1. `agent.followup(sentinel)` wakes the driver, which opens `turn/start` and
 *    `step/start` itself, so `phase.lastTurn` advances normally.
 * 2. `agent/pre-step` recognises the sentinel and enters the step with it alone.
 * 3. `agent/request` runs with the step open, the sentinel not yet appended and
 *    no request header written: it restores the Turn's files if asked, appends
 *    the replacement, and cancels the turn with {@link RETRACT_HOOK}.
 * 4. `prepareRequest` then throws on the aborted signal a line later, so the
 *    sentinel never lands, no model request is made, and the turn closes as
 *    `{ kind: 'aborted' }` — `agent/error` and the error card stay untouched.
 *
 * @module dsh-redo
 */

import { randomUUID } from 'node:crypto'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
// Type-only: pull the `fs/*-intent` and `tools/pre-execute` event declarations
// into the Cordis `Events` map. Neither package is imported at runtime.
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-tools'

import {
  CaptureLedger, markTurnUnobserved, readSnapshotRange, recordEmptyTurn, TurnCapture, whenAllRecorded, whenRecorded,
} from './record.ts'
import {
  applyRestorePlan, mergeSnapshots, planRestore,
  type RestorePlan, type RestoreReport, type SkipReason, type SkippedPath,
} from './restore.ts'
import type { TurnCoverage } from './index-format.ts'
import type { StoreConfig } from './snapshot.ts'
import { RETRACT_HOOK, RETRY_NOT_ADMITTED, formatRestoreSummary } from './protocol.ts'
import { acquireWriterLock } from './writer-lock.ts'
import { bootInjection } from './boot.ts'

/**
 * The one Host event this plugin listens to, declared locally.
 *
 * `@deepseek-ai/dsh-host-webserver` is not a dependency of this plugin (the whole
 * point of the row is that the page learns nothing else from us), so its `Events`
 * entry is restated here. It matches upstream exactly —
 * `packages/host/webserver/src/index.ts` declares
 * `'webserver/index-inject'(table: IndexInjection[], peer: PeerScope): void`, and
 * `injections.ts` types a row as `{kind:'global', name, value}` — and a
 * declaration the plugin does not call with anything else is cheaper than a
 * runtime dependency on a host package.
 */
declare module '@deepseek-ai/cordis' {
  interface Events {
    'webserver/index-inject'(
      table: { push(row: { kind: 'global', name: string, value: unknown }): unknown },
      peer: { readonly principal?: { readonly kind?: string } } | undefined,
    ): void
  }
}
export const name = 'redo'
/**
 * Services this plugin needs.
 *
 * `fs` is a plain required name because cordis `inject` accepts **only** service
 * names — it has no optional-dependency syntax on this version. A declaration
 * like `['fs', { required: false }]` is read as two dependencies (the string
 * `fs` plus a junk object key), so the fiber waits forever and the plugin never
 * activates: that is exactly how a build which passed every unit test booted as
 * `pending (waiting for service: fs,[object Object])`.
 *
 * Requiring it costs nothing in practice: `fs` ships with the base and Web
 * bundles. A composition without it simply does not load this plugin, which is
 * the correct outcome now that file restore depends on it.
 */
export const inject = ['agents', 'commands', 'fs']


/**
 * Source kind of the sentinel that wakes the loop for one retraction.
 *
 * This is not a harness vocabulary entry: no other producer emits it, nothing
 * reads it, and the message is cancelled before it could be appended, so it
 * never reaches the log or a provider. It exists so `agent/pre-step` can tell
 * the rewind's own wake apart from a human prompt, which is what keeps a
 * retraction from consuming a message the user just sent.
 */
const SENTINEL_KIND = 'redo-retract'

/**
 * Request-id prefix of the message one retry sends.
 *
 * Distinct from the retired `redo:` prefix on purpose: that one asked the Host to
 * rewind from a message the **client** sent, which is the second implementation
 * this change removes. Here the rewind is owned by the operation, and this prefix
 * only keeps the new rpcId unique and recognisable in a log.
 */
const RETRY_RPC_PREFIX = 'redo/retry:'

/**
 * Largest file one snapshot copy stores.
 *
 * A file past this is recorded as masked and reported by the restore instead of
 * being stored: silently skipping it would make a partial rewind look complete,
 * and storing it would let one large build artifact grow the home directory
 * without bound.
 */
const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024

/** Default Turn snapshots kept per Session, matching Claude Code's rewind menu. */
const DEFAULT_KEEP_TURNS = 100

/** Default age after which a Session's snapshots are swept, matching `cleanupPeriodDays`. */
const DEFAULT_KEEP_DAYS = 30

/** Largest accepted snapshot copy, so a typo cannot turn the store into a disk bomb. */
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024

/**
 * User-editable plugin settings.
 *
 * A profile sets these in `cordis.patch.yml` under the `redo` entry, which is
 * how every DSH plugin takes configuration. Retention is configurable rather
 * than fixed because the right number is a property of the machine, not of this
 * code: a laptop wants short retention, a fast disk tolerates more.
 */
export interface Config {
  /** Turns per Session whose snapshot survives; older ones are swept. */
  keepTurns?: number
  /** Days after a Session's last write before its snapshots are swept. */
  keepDays?: number
  /** Inclusive byte cap on one stored file copy. */
  maxFileBytes?: number
}

/** One resolved, validated settings value. */
export interface ResolvedConfig {
  readonly keepTurns: number
  readonly keepDays: number
  readonly maxFileBytes: number
}

/**
 * Validate one raw `Config` value.
 *
 * Hand-written instead of a Schemastery graph so this package keeps its
 * zero-runtime-dependency rule (cordis only needs `~standard.validate`). Every
 * bound is checked: a negative or non-integer value is a configuration error,
 * not something to silently coerce.
 *
 * @param raw - the raw config, as the loader received it.
 * @returns the resolved settings with defaults applied.
 * @throws when a value is present but outside its accepted range.
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  const value = (raw ?? {}) as Config
  const number = (name: string, fallback: number, min: number, max: number): number => {
    const candidate = value[name as keyof Config]
    if (candidate === undefined) return fallback
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < min || candidate > max) {
      throw new TypeError(`redo: config.${name} must be an integer in [${min}, ${max}]`)
    }
    return candidate
  }
  return {
    keepTurns: number('keepTurns', DEFAULT_KEEP_TURNS, 1, 10_000),
    keepDays: number('keepDays', DEFAULT_KEEP_DAYS, 1, 3650),
    maxFileBytes: number('maxFileBytes', SNAPSHOT_MAX_BYTES, 1, MAX_SNAPSHOT_BYTES),
  }
}

/** Standard-schema shape cordis validates a plugin config with. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-redo',
    validate: (value: unknown) => ({ value: resolveConfig(value) }),
  },
} as const

/** What the `/redo` command accepts. */
const USAGE = '/redo <message seq> [files|restore|retry|retry-files]'

/** Where one operation is in its life, for the hooks that may observe it. */
type OperationStage =
  /** The command is doing its read-only pass; no wake has been queued yet. */
  | 'preflight'
  /** A retraction sentinel is queued and waiting for the loop's own turn. */
  | 'queued'
  /** The loop opened the step this operation will write its replacement in. */
  | 'admitted'
  /** The outcome is known; no hook may enter the operation again. */
  | 'done'

/**
 * One destructive operation's ownership of its agent.
 *
 * A command claims this slot **synchronously, before its first await**, and
 * every conflicting command is refused while it exists. That is what makes the
 * ownership durable: a check that ran before a disk read and a registration
 * written after it leave a window where two clicks both pass, the second
 * replaces the first's registration, and one of them ends up waiting for an
 * outcome that can no longer arrive. A slot is retired only by the operation
 * that owns it (compare-and-delete), so a late cleanup cannot drop a newer
 * operation's ownership.
 */
interface Operation {
  /** Message id of the sentinel that wakes the loop; also the operation's identity. */
  readonly id: string
  /** Session seq the operation was asked to undo. */
  readonly target: number
  /**
   * Which command this is.
   *
   * `restore` runs on the maintenance boundary and opens no turn; `retract` asks
   * the loop for one and cancels it; `retry` asks for one and lets it finish.
   */
  readonly mode: 'retract' | 'restore' | 'retry'
  /**
   * The pre-flighted file restore, once the read-only pass produced one.
   *
   * Retract decides it **before** asking the loop for a turn, so a restore that
   * cannot happen refuses the click without leaving an empty `aborted` turn in
   * the log. Restore-only never carries one: its pass and its apply both run on
   * the maintenance boundary.
   */
  plan: RestorePlan | undefined
  stage: OperationStage
  /**
   * The Turn the loop opened for this operation, once `agent/pre-step` admitted
   * it.
   *
   * The command settles on **this** turn's end (or on disposal), not on a global
   * "the agent is idle": waiting for idleness also waits for a user's next
   * message or a goal round that has nothing to do with the click.
   */
  turn: number | undefined
  /** Resolves when that Turn closed, whatever the turn's own outcome was. */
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

/**
 * One tool execution as this plugin saw it.
 *
 * `turn` is bound at `tools/pre-execute` and never re-read: the Turn that
 * started a tool owns its writes, even when the tool finishes after that Turn
 * closed. `visible` becomes true the moment the execution touches `ctx.fs` at
 * all — a tool that reads through the service can only change files through an
 * intent this plugin sees, so it stops being an opaque write risk.
 */
interface ExecutionRecord {
  readonly agent: Agent
  /** Whether the call runs on this process's `fs`; `false` means another execution host. */
  readonly local: boolean
  /** Turn that was open when the call started, or undefined outside any Turn. */
  readonly turn: number | undefined
  /** Tool name, for the coverage report. */
  readonly name: string
  /** Whether the execution showed any `fs` activity. */
  visible: boolean
}

/**
 * Start one operation and hand back the promise its command awaits.
 * @param mode - which destructive command this is.
 * @param target - seq of the message being retracted or restored.
 * @returns the operation, with its sentinel id already minted.
 */
function beginOperation(mode: Operation['mode'], target: number): Operation {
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
      // One settle, one answer: a hook can abandon an operation that another
      // hook then still reaches, and the command must not flip.
      if (operation.outcome !== undefined) return
      operation.outcome = result
      resolve(result)
    },
  }
  return operation
}

/**
 * Whether one message is this plugin's own wake rather than user input.
 *
 * The source kind is a private marker: no other producer emits it, nothing
 * reads it, and a message carrying it is never appended. Filtering by it is how
 * a batch can be cleaned without touching what the human sent.
 *
 * @param message - one claimed message.
 * @returns whether it is an internal sentinel.
 */
function isInternalSentinel(message: { readonly source: unknown }): boolean {
  return (message.source as { kind?: unknown }).kind === SENTINEL_KIND
}

/**
 * Build the sentinel message that asks the loop for a retraction turn.
 * @param id - the operation's own message id.
 * @returns a user message the loop claims, enters with, and then never appends.
 */
function sentinelMessage(id: string): UserMessage {
  return {
    // The id doubles as the sentinel's identity check at pre-step and as the
    // inbox-uniqueness key, so it is minted per operation rather than reused.
    id: id as never,
    role: 'user',
    content: [],
    source: { kind: SENTINEL_KIND } as unknown as UserMessage['source'],
  }
}

/** One pending rewind, recorded at pre-step and consumed at request. */
type RedoPlan =
  /** The user's own retried prompt carries the rewind. */
  | { readonly kind: 'retry'; readonly turn: number; readonly step: number; readonly operation: Operation }
  /** The sentinel the command queued for one operation. */
  | { readonly kind: 'retract'; readonly turn: number; readonly step: number; readonly operation: Operation }

/** Why a target cannot be rewritten. */
type Refusal = 'missing' | 'head' | 'not-user'

/** Host-facing text for one refusal, thrown into the turn. */
const REFUSAL_THROWN: Record<Refusal, string> = {
  missing: 'is no longer part of the active context',
  head: 'is the protected session head',
  'not-user': 'is not a human user message',
}

/** Human-facing text for one refusal, returned as the command result. */
const REFUSAL_SHOWN: Record<Refusal, string> = {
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
 * Explain why paths were left alone, grouped by reason.
 *
 * The command result is the only channel a restore can report through, so a
 * refusal that only said "some files failed" would be as unhelpful as silence.
 *
 * @param skipped - the report's un-restored paths.
 * @returns a short, readable clause.
 */
function describeSkips(skipped: readonly SkippedPath[]): string {
  const counts = new Map<SkipReason, number>()
  for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1)
  const parts = [...counts].map(([reason, count]) => `${String(count)} × ${SKIP_LABEL[reason]}`)
  const failure = skipped.find(item => item.reason === 'failed' && item.detail !== undefined)
  return failure?.detail === undefined ? parts.join(', ') : `${parts.join(', ')} (${failure.detail})`
}

/** What one range restore did, or why it refused. */
type RestoreRun =
  | { readonly ok: true; readonly report: RestoreReport; readonly text: string }
  | { readonly ok: false; readonly text: string }

/**
 * Whether one message id is on the conversation surface right now.
 *
 * A retry's whole point is that the new message is admitted, and the Host settles
 * the command on its turn's end — before the loop has finished admitting the
 * message. Reading the surface afterwards is what lets the command report
 * "rewound but not sent" instead of calling a half-finished step a success.
 *
 * @param agent - agent whose surface is inspected.
 * @param messageId - the message the retry enqueued.
 * @returns true when that message is part of the active context.
 */
function isOnSurface(agent: Agent, messageId: string): boolean {
  for (const seq of agent.session.surface.nodes) {
    // oxlint-disable-next-line typescript/no-deprecated -- guarded legacy history read
    const event = agent.session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    if ((event.data as UserMessage).id === (messageId as never)) return true
  }
  return false
}

/**
 * Whether `target` can be rewritten right now.
 * @param agent - agent whose session surface is inspected.
 * @param target - session seq the human asked to redo.
 * @returns the refusal, or undefined when the rewind is legal.
 */
function refusalOf(agent: Agent, target: number): Refusal | undefined {
  const session = agent.session
  const nodes = [...session.surface.nodes]
  const start = nodes.indexOf(target as SessionSeq)
  if (start < 0) return 'missing'
  if (start === 0) return 'head'
  // Existing-history read: the owning turn already committed this message, and
  // the sync reader is the only accessor available from an agent scope here.
  // oxlint-disable-next-line typescript/no-deprecated -- guarded legacy history read
  const event = session.eventAt(target as SessionSeq)
  if (event?.type !== 'user/message' || event.data.source.kind !== 'user') return 'not-user'
  return undefined
}

/**
 * Rewind the model context to `target` inside the open step.
 *
 * The replacement is an empty `system/message`: an empty system, developer, or
 * assistant node projects to no model message, and the Chat target hides a
 * system node that entered by replacement. A user message cannot be used — it
 * always projects, so the model would receive an empty user turn.
 *
 * `agent/request` runs before the claimed prompt is appended, so the shadowed
 * range ends at the surface tail as it stands now: a message written afterwards
 * survives and becomes the head of the context. A retraction writes nothing
 * afterwards, so the tail it shadows is the whole rest of the conversation.
 *
 * @param agent - agent whose session surface is rewritten.
 * @param target - seq of the user message to drop, together with the tail.
 * @param turn - open turn that owns this append.
 * @param step - open step that owns this append.
 * @returns the seq of the appended replacement.
 * @throws when the target is no longer part of the active context, or is not a
 *   human user message.
 */
function rewind(agent: Agent, target: number, turn: number, step: number): SessionSeq {
  const why = refusalOf(agent, target)
  if (why !== undefined) throw new Error(`redo: message ${target} ${REFUSAL_THROWN[why]}`)
  const nodes = [...agent.session.surface.nodes]
  const shadowed = nodes.slice(nodes.indexOf(target as SessionSeq))
  return agent.session.append('system/message', {
    turn,
    step,
    message: {
      // A fresh identity keeps the empty node unique; it never reaches a provider.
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

/** What one `/redo` argument asked for. */
type RedoCommand =
  /** Retract `target` and everything after it, permanently. */
  | { readonly kind: 'retract'; readonly target: number; readonly restore: boolean }
  /** Put the target's Turn's files back and leave the conversation alone. */
  | { readonly kind: 'files'; readonly target: number }
  /**
   * Regenerate: retract `target` and everything after it, then send the target's
   * own durable content again as one new message.
   *
   * The Host owns this whole step. Doing it from the browser meant a client-side
   * `prompt(queue)` decided the queue semantics, that the images had to travel as
   * base64 over the wire, and that a local `running` check stood between the user
   * and the Host's own admission — all of which this command removes.
   */
  | { readonly kind: 'retry'; readonly target: number; readonly restore: boolean }

/**
 * Parse the `/redo` argument.
 *
 * The client calls this command; the human never types it. The extra words are
 * part of that call, not a user-facing grammar:
 *
 * - `files` retracts the conversation **and** puts the workspace back, so the
 *   two facts never disagree;
 * - `restore` restores the files **without** touching the conversation — the
 *   "the code broke but the discussion was useful" case that Cline calls
 *   Restore Files and Claude Code calls Restore code;
 * - `retry` and `retry-files` are the two regeneration modes: the same
 *   retraction, followed by one new message carrying the original content (and,
 *   for `retry-files`, the strict file restore first).
 *
 * @param rawInput - command text after the verb, verbatim.
 * @returns the requested action, or undefined when malformed.
 */
function parseRedoCommand(rawInput: string): RedoCommand | undefined {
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
 * Build the message one retry sends, from the target's own durable content.
 *
 * Reading it back from the log is what makes the message the *user's* content
 * rather than a copy the browser sent: the bytes never travel, the attachment
 * references are the same durable ones, and the block shape is exactly what the
 * original carried. A new id is required because the message is a new event, and
 * the operation's own id is reused so `agent/pre-step` can recognise it.
 *
 * @param agent - agent whose log holds the target.
 * @param target - session seq of the message to send again.
 * @param id - the operation's id, used as the new message's id.
 * @returns the message to enqueue, or undefined when the log has no content.
 */
function retryMessageFor(agent: Agent, target: number, id: string): UserMessage | undefined {
  // Existing-history read: the message is durable and was already appended.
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
      // Not `redo:`: this is an ordinary send the Host authored. The rewind is
      // named by the operation, not smuggled through the request id.
      rpcId: `${RETRY_RPC_PREFIX}${String(target)}:${id}`,
    } as unknown as UserMessage['source'],
  }
}

/**
 * Resolve the snapshot store's location and byte cap.
 *
 * Snapshots must outlive the Host process: the whole point is that a rewind is
 * still possible after a restart, so they live under the Harness home rather
 * than a temporary directory. `dshHomePath` is provided by the Host; a host that
 * does not provide it (or an older one) gets no recorder at all rather than
 * snapshots in a location the user cannot find.
 *
 * @param ctx - host context.
 * @param settings - resolved user settings, which bound one copy's size.
 * @returns the store configuration, or undefined when snapshots are unavailable.
 */
function storeConfig(ctx: Context, settings: ResolvedConfig): StoreConfig | undefined {
  const home = serviceOf(ctx, 'dshHomePath') as ((...segments: string[]) => string) | undefined
  if (home === undefined) return undefined
  return { root: home('redo', 'snapshots'), maxBytes: settings.maxFileBytes }
}

/**
 * Read one optional service, tolerating a context that has no registry.
 *
 * A host always provides `get`; a test double need not, and a plugin that
 * treats an absent optional service as a crash would make every minimal
 * harness carry the whole service graph.
 *
 * @param ctx - host context.
 * @param name - service name.
 * @returns the service, or undefined when it is absent or unreachable.
 */
function serviceOf(ctx: Context, name: string): unknown {
  const lookup = (ctx as { get?: (service: string) => unknown }).get
  return typeof lookup === 'function' ? lookup.call(ctx, name) : undefined
}

/**
 * Resolve the Turn a message seq belongs to.
 *
 * The log numbers Turns, and a rewind restores the state the *Turn* started
 * from — every message in that Turn is retracted together, so the snapshot of
 * any of them is the same one.
 *
 * @param agent - agent whose session log is read.
 * @param target - session seq of the message being retracted.
 * @returns the Turn number, or undefined when it cannot be determined.
 */
function turnOf(agent: Agent, target: number): number | undefined {
  const session = agent.session
  let turn: number | undefined
  for (const event of session.snapshotEvents()) {
    if (event.seq > target) break
    if (event.type === 'turn/start') turn = event.data.turn
  }
  return turn
}

/**
 * The newest Turn the session log has closed.
 *
 * A rewind from `target` shadows every Turn after it, so the snapshot range ends
 * here. `agent.status === 'idle'` guarantees nothing is open, which is why a
 * `turn/end` is the right upper bound.
 *
 * @param agent - agent whose session log is read.
 * @returns the last closed Turn number, or undefined before the first turn ends.
 */
function lastClosedTurn(agent: Agent): number | undefined {
  let turn: number | undefined
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'turn/end') turn = event.data.turn
  }
  return turn
}

/**
 * Install the redo command, the retraction hooks, and the snapshot recorder.
 * @param ctx - host context carrying the agent registry, the command registry,
 *   and the filesystem whose write intents drive snapshots.
 * @param config - user settings from the profile; absent means the defaults.
 */
export function apply(ctx: Context, config?: Config): void {
  const settings = resolveConfig(config)
  const plans = new WeakMap<Agent, RedoPlan>()
  /**
   * The destructive operations currently owning each agent.
   *
   * Every `/redo` variant that can write — retraction, retraction plus file
   * restore, restore-only — claims its slot here synchronously, before its
   * first await. Two commands then cannot both pass the check and race on disk,
   * and the slot is retired only by the operation that owns it.
   */
  const operations = new WeakMap<Agent, Operation>()
  /**
   * The operation owning each Session, keyed by Session id.
   *
   * `operations` is keyed by Agent, which is the right owner for the click, but
   * a `turn/end` notification carries the Session. This table is how the loop's
   * own turn boundary reaches the operation that is waiting for it, without
   * asking "is the agent idle" — a question that also answers for turns nobody
   * clicked.
   */
  const activeBySession = new Map<string, Operation>()
  /**
   * Agents whose Session is already gone.
   *
   * A retraction must not try to write its cleanup into a disposed Session, and
   * the loop can no longer consume a sentinel for one either. The cancellation
   * that races a disposal therefore ends here instead of appending.
   */
  const disposed = new WeakSet<Agent>()

  const store = storeConfig(ctx, settings)
  const captures = new Map<Agent, TurnCapture>()
  /** The live agent of each Session, so a `turn/end` can name what its Turn ran. */
  const agentsOf = new Map<string, Agent>()
  /**
   * Turns whose `agent/pre-step` this plugin actually observed, per Session.
   *
   * An index may only claim "watched from the start" for such a Turn; for any
   * other Turn the honest record says so, because a write it never saw would
   * otherwise be certified as absent.
   */
  const observedTurns = new Map<string, Set<number>>()
  /**
   * The Turn currently open for each Session, read off its event stream.
   *
   * A tool execution is bound to the Turn that is open when it **starts**, and a
   * file write is attributed to that binding. Deriving the Turn from "whichever
   * Turn is open now" instead would credit a late tool to the next Turn the user
   * started, which is how a retraction once came to restore the wrong span.
   */
  const openTurnBySession = new Map<string, number>()
  /** The last Turn each Session closed, so a write arriving afterwards is not silently ignored. */
  const closedTurnBySession = new Map<string, number>()
  /**
   * Turns in which this plugin itself wrote files through a restore.
   *
   * Those writes do not pass through `fs/*-intent` (the restore applies with
   * node's fs directly), so they are not in the Turn's capture set. Recording
   * such a Turn as "ran no tool, changed nothing" would let a later, wider
   * retraction certify a state it cannot undo.
   */
  const selfWrittenTurns = new Map<string, Set<number>>()
  /**
   * Tool executions of each open Turn, per Session.
   *
   * Bound at `tools/pre-execute` and kept until the Turn ends. An execution stays
   * in the set until it shows `fs` activity; what is left when the Turn closes is
   * exactly the set of tools that could have changed files without this plugin
   * seeing it, and that is what makes a mixed file-tool/shell Turn honestly
   * incomplete instead of a clean restore.
   */
  const executionsByTurn = new Map<string, Map<number, Set<ExecutionRecord>>>()
  const logger = ctx.logger ?? console
  // Narrowed once here: `store` is a `const`, so this alias keeps the guards
  // below honest without a non-null assertion at every use.
  const snapshotStore = store
  /**
   * Owns the open/closing lifecycle of captures and the retention sweeps that
   * must see them. A capture leaving the open set here does not lose its
   * protection until its index is on disk.
   */
  const ledger = snapshotStore === undefined ? undefined : new CaptureLedger(snapshotStore)
  /**
   * Whether this process may mutate the snapshot store, and why not.
   *
   * Two Host processes sharing one `$DSH_HOME` would sweep each other's live
   * copies: the in-process store lock cannot see another process. Acquisition is
   * synchronous, during activation, so there is no window in which this Host
   * records before knowing whether it owns the store. A process that does not own
   * it treats the store as read-only: it captures nothing, publishes nothing,
   * sweeps nothing, and refuses every file restore instead of racing.
   */
  const writer = snapshotStore === undefined ? undefined : acquireWriterLock(snapshotStore)
  /** Whether snapshot mutation is available in this process. */
  const writesSnapshots = writer?.kind === 'owner'
  /** The refusal a file-writing action owes the user when it cannot run here. */
  const noWriterText = (): string => {
    if (writer === undefined) return 'redo: file snapshots are unavailable on this host'
    if (writer.kind === 'owner') return 'redo: file snapshots are unavailable in this process'
    if (writer.kind === 'held') {
      return `redo: the snapshot store is owned by another Host process (${writer.detail}); file snapshots are read-only here`
    }
    return `redo: file snapshots cannot be made exclusive in this process (${writer.detail}); they are read-only here`
  }
  // The page needs the store root to read the same index this Host writes, and
  // the official injection table is the channel for it. The row is built per
  // render, so it always names the root this process actually uses — and it is
  // owner-only, because the page it lands in is the owner's.
  ctx.on('webserver/index-inject', (table, peer) => {
    const separator = process.platform === 'win32' ? '\\' : '/'
    table.push(bootInjection(snapshotStore?.root, peer, separator))
  })
  // The lock must outlive every write this process queued, and it must never be
  // removed while a queued close could still be writing an index the next owner
  // would not see.
  ctx.effect(() => () => {
    if (writer?.kind !== 'owner') return
    void whenAllRecorded().then(() => { writer.lock.release() }).catch((error: unknown) => {
      logger.warn(`redo: cannot release the snapshot store lock: ${String(error)}`)
    })
  }, 'dsh-redo: snapshot store writer lock')

  /**
   * The recorder for a Turn, created on first use.
   * @param agent - agent whose Turn is recording.
   * @param turn - the open Turn number.
   * @returns the recorder bound to that Turn.
   */
  const captureFor = (agent: Agent, turn: number): TurnCapture => {
    const existing = captures.get(agent)
    if (existing !== undefined && existing.matches(agent.session.id, turn)) return existing
    const created = new TurnCapture(snapshotStore as StoreConfig, agent.session.id, turn, message => { logger.warn(message) })
    captures.set(agent, created)
    ledger?.track(created)
    return created
  }

  const fs = serviceOf(ctx, 'fs') as { processPath(target: unknown): string } | undefined
  if (snapshotStore !== undefined && fs !== undefined) {

    // The actor is the `ToolExecution`; map it back to the agent that owns the
    // open Turn. `weakly` so a finished execution does not pin its agent.
    //
    // `local` is the execution host fact, not a guess from the path: a call with
    // no `host` runs on this process's `fs`, while a call with one writes that
    // host's files — possibly another machine, possibly this one under a
    // registered exec host. The host's own contract makes exactly this
    // distinction (`ToolExecution.host`: "undefined for the local host"), and
    // `workspace-changes` reads it the same way.
    const owners = new WeakMap<object, ExecutionRecord>()

    /**
     * Note that one execution showed `fs` activity.
     *
     * An execution that reads or writes through `ctx.fs` can only *change* files
     * through an intent this plugin sees, so it stops being opaque the moment it
     * touches the service at all. The read-only event is enough: a tool that
     * observed a file and wrote nothing put nothing on disk.
     *
     * @param actor - the execution the fs event named.
     */
    const markVisible = (actor: object | undefined): void => {
      if (actor === undefined) return
      const record = owners.get(actor)
      if (record !== undefined) record.visible = true
    }

    /**
     * Capture a path about to be written, if it belongs to an agent's Turn.
     *
     * The capture is awaited: `next()` only returns the write *decision*, and
     * the tool performs the write after this waterfall settles. A capture that
     * merely started would race the write and capture the new bytes instead of
     * the old ones, which silently turns a restore into a no-op.
     *
     * The Turn is the one the execution was **bound to when it started**, not the
     * one open now: a tool that finishes after its Turn closed belongs to the
     * Turn that started it, and crediting its write to the next Turn would let a
     * rewind restore the wrong span.
     *
     * A write on a non-local execution host is recorded as unrestorable and
     * **not** read: its target belongs to that host's files, so asking the local
     * `fs` to name it would either fail or resolve a same-named local file. The
     * refusal is stored with the Turn, so the restore can report it instead of
     * claiming the span changed nothing.
     *
     * @param target - the resolved target the tool is about to mutate.
     * @param actor - the tool execution, when the write came from one.
     * @returns once the captured bytes are on disk.
     */
    const capture = async (target: { readonly targetKey: string; readonly displayPath: string }, actor: object | undefined): Promise<void> => {
      // A process that does not own the store must not create copies: its indexes
      // are never written either, so the Turn reads as unprovable instead of
      // pretending this process watched it.
      if (!writesSnapshots) return
      const owner = actor === undefined ? undefined : owners.get(actor)
      if (owner === undefined) return
      owner.visible = true
      const sessionId = owner.agent.session.id
      const turn = owner.turn
      if (turn === undefined) {
        // Started outside any Turn this plugin saw: no index can describe where
        // that write belongs, so the most recent closed Turn must stop claiming
        // it changed nothing.
        void downgrade(sessionId, closedTurnBySession.get(sessionId))
        return
      }
      if (openTurnBySession.get(sessionId) !== turn) {
        // Its Turn closed while the tool was still running. The published index
        // cannot describe this write and a capture created now would never be
        // published, so the Turn's record is downgraded instead.
        void downgrade(sessionId, turn)
        return
      }
      const recorder = captureFor(owner.agent, turn)
      if (!owner.local) {
        recorder.noteUnrestorable(target.displayPath, 'exec-host')
        return
      }
      let absolute: string
      try {
        absolute = fs.processPath(target as never)
      } catch {
        // A target this backend cannot name in the host's world is not a file
        // this store can restore; leaving it uncaptured is the honest answer.
        return
      }
      recorder.capture(absolute)
      await recorder.settled()
    }

    /** Downgrade one closed Turn's record, logging a failure instead of failing the tool. */
    const downgrade = async (sessionId: string, turn: number | undefined): Promise<void> => {
      if (turn === undefined || snapshotStore === undefined) return
      await markTurnUnobserved(snapshotStore, sessionId, turn).catch((error: unknown) => {
        logger.warn(`redo: cannot mark turn ${String(turn)} unknown after a late write: ${String(error)}`)
      })
    }

    // `prepend` is load-bearing: the shipped `fs-observation-policy` occupies
    // this same single decision slot and never calls `next()`, so a listener
    // registered after it would not run at all.
    ctx.on('fs/write-intent', async (target, actor, next) => {
      markVisible(actor)
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })
    ctx.on('fs/edit-intent', async (target, actor, next) => {
      markVisible(actor)
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })
    ctx.on('fs/delete-intent', async (target, actor, next) => {
      markVisible(actor)
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })

    // An observation is the other half of "this execution is fs-mediated": a
    // tool that only read a file cannot have changed it, so it must not be
    // reported as an opaque write risk. The contract makes this a synchronous
    // emit, so this listener records and returns.
    ctx.on('fs/observed', (_target, _observation, actor) => {
      markVisible(actor)
    })

    // Bind each execution to its agent and to the Turn that is open now, before
    // the tool body runs: this is the only place the `ToolExecution` object is
    // guaranteed to carry an agent, and the last place its `host` is fixed by
    // the registry rather than inferred here. The binding is what lets a write be
    // attributed to the Turn that started it rather than the one that happens to
    // be open when the write lands.
    ctx.on('tools/pre-execute', async (exec, next) => {
      const agent = exec.agent
      if (agent !== undefined) {
        const sessionId = agent.session.id
        const turn = openTurnBySession.get(sessionId)
        // `ToolExecution.host` arrived in 0.3.0-rc.1; on 0.2.2-rc.5 the field is
        // absent at both type and runtime, which is the same default-local case.
        const host = (exec as { readonly host?: unknown }).host
        const record: ExecutionRecord = {
          agent,
          local: host === undefined,
          turn,
          name: typeof exec.name === 'string' && exec.name !== '' ? exec.name : 'tool',
          visible: false,
        }
        owners.set(exec, record)
        if (turn !== undefined) {
          const turns = executionsByTurn.get(sessionId) ?? new Map<number, Set<ExecutionRecord>>()
          const runs = turns.get(turn) ?? new Set<ExecutionRecord>()
          runs.add(record)
          turns.set(turn, runs)
          executionsByTurn.set(sessionId, turns)
        }
      }
      return next()
    })
  }

  /**
   * Decide what putting `target`'s Turn and every later Turn back would do.
   *
   * Strictly read-only, and callable before the loop is asked for a turn: a
   * refusal that needs no write is worth nothing if producing it costs an empty
   * `aborted` turn in the log, which is exactly what a failing strict restore
   * used to leave behind. The plan it returns is the very thing
   * {@link applyRestorePlan} later carries out, so the copies on disk are
   * classified once instead of being re-derived behind the user's back.
   *
   * A rewind retracts a span, not one Turn, so restoring only the target's own
   * snapshot would leave the workspace describing work the model no longer
   * remembers: a later Turn may have edited a file the target's Turn never
   * touched, or created one that has to disappear. The merged snapshot keeps
   * each path's **earliest** captured side, which is exactly the state the
   * workspace had when the target's Turn started.
   *
   * @param agent - agent owning the Session.
   * @param target - session seq of the message whose Turns are restored.
   * @returns the plan, or the text explaining why no restore can run.
   */
  const planRange = async (agent: Agent, target: number): Promise<
    { readonly ok: true; readonly plan: RestorePlan } | { readonly ok: false; readonly text: string }
  > => {
    if (snapshotStore === undefined || !writesSnapshots) {
      return { ok: false, text: noWriterText() }
    }
    const turn = turnOf(agent, target)
    if (turn === undefined) {
      return { ok: false, text: `redo: message ${String(target)} is not inside a turn` }
    }
    const throughTurn = lastClosedTurn(agent)
    if (throughTurn === undefined || throughTurn < turn) {
      return { ok: false, text: `redo: the turn of message ${String(target)} has not closed` }
    }
    // A Turn's index is written when the Turn ends, and `whenIdle()` only proves
    // the loop is at rest, not that the write reached the disk. Wait for this
    // Session's queued index writes first, or a Turn that just finished would be
    // reported as a missing index.
    await whenRecorded(agent.session.id)
    const range = await readSnapshotRange(snapshotStore, agent.session.id, turn, throughTurn)
    const merged = mergeSnapshots(range.snapshots)
    if (merged === undefined) {
      if (range.integrity.kind === 'swept') {
        return {
          ok: false,
          text: `redo: the file snapshots for turn ${String(turn)} were reclaimed by retention`
            + ` (${range.integrity.detail}); nothing can be restored`,
        }
      }
      if (range.integrity.kind === 'corrupt') {
        return {
          ok: false,
          text: `redo: the file snapshots for turn ${String(turn)} are unreadable (${range.integrity.detail}); nothing can be restored`,
        }
      }
      // Overwhelmingly the shell case: a Turn whose files were changed by a
      // terminal command has no snapshot at all, because this plugin only sees
      // file-tool intents. Say that instead of reporting a clean restore.
      return {
        ok: false,
        text: `redo: turn ${String(turn)} has no file snapshots; files changed by terminal commands cannot be restored`,
      }
    }
    return { ok: true, plan: await planRestore(merged, snapshotStore, range.integrity) }
  }

  /**
   * The refusal a strict restore owes the user, or undefined when it can run.
   *
   * Strict means "all or nothing": a path that is already known to be
   * unrestorable — or a Turn span that cannot be proven complete — must refuse
   * the retraction before anything is written, so the conversation and the
   * workspace can never end up describing different histories.
   *
   * @param plan - the pre-flighted restore.
   * @returns the refusal text, or undefined when every path can be acted on.
   */
  const strictRefusal = (plan: RestorePlan): string | undefined => {
    if (plan.integrity.kind !== 'complete') {
      return `redo: cannot prove a complete file snapshot range for turn ${String(plan.turn)}`
        + ` (${plan.integrity.detail}); the conversation was left unchanged and no file was written`
    }
    if (plan.skipped.length === 0) return undefined
    const total = plan.ready.length + plan.skipped.length
    return `redo: cannot restore ${String(plan.skipped.length)} of ${String(total)} files`
      + ` (${describeSkips(plan.skipped)}); the conversation was left unchanged and no file was written`
  }

  /**
   * Put the files of `target`'s Turn and every later Turn back, and report.
   *
   * The loose half of the two strictnesses: a user who clicked "restore the
   * files only" wants the files, so a partial result with a readable report
   * beats refusing everything. The retraction path is strict instead (see
   * {@link strictRefusal}), because there a partial restore would leave the
   * conversation retracted while the workspace still describes the old work.
   * The loose result still says when the range it could restore was incomplete.
   *
   * @param agent - agent owning the Session.
   * @param target - session seq of the message whose Turns are restored.
   * @param signal - the maintenance signal, checked between paths.
   * @returns the applied report or the refusal text.
   */
  const restoreRange = async (agent: Agent, target: number, signal?: AbortSignal): Promise<RestoreRun> => {
    const planned = await planRange(agent, target)
    if (!planned.ok) return planned
    const report = await applyRestorePlan(planned.plan, {
      config: snapshotStore as StoreConfig,
      overwrite: true,
      signal,
    })
    const text = formatRestoreSummary({
      restored: report.restored.length,
      removed: report.removed.length,
      skipped: report.skipped.length,
    })
    const details: string[] = []
    if (report.skipped.length > 0) details.push(describeSkips(report.skipped))
    if (report.stopped === 'cancelled') details.push('stopped before every path was handled (cancelled)')
    if (report.integrity.kind !== 'complete') details.push(`range incomplete: ${report.integrity.detail}`)
    if (details.length === 0) return { ok: true, report, text }
    logger.warn(`redo: turn ${String(planned.plan.turn)} restore of ${agent.session.id}: ${details.join('; ')}`)
    return { ok: true, report, text: `${text}; ${details.join('; ')}` }
  }

  /**
   * Retire one operation's ownership slot, but only while it still owns it.
   *
   * Compare-and-delete, not `delete`: a command that ends late must never drop
   * the slot of an operation that started after it. The slot is what makes a
   * second destructive click an explicit refusal instead of an implicit queue.
   *
   * @param agent - agent the operation was started for.
   * @param operation - the operation whose command is returning.
   */
  const releaseOperation = (agent: Agent, operation: Operation): void => {
    if (operations.get(agent) === operation) operations.delete(agent)
  }

  /**
   * Record one operation's outcome, once.
   * @param operation - the operation that ended.
   * @param result - the command result its caller should see.
   */
  const finishOperation = (operation: Operation, result: CommandResult): void => {
    operation.stage = 'done'
    operation.settle(result)
  }

  /**
   * Remove this operation's own queued wake, and nothing else.
   *
   * The loop settles a claim at `step/start`, but a retraction whose step never
   * opened — no model route, prompt assembly threw — gets its claim *returned*
   * to the `next-turn` head before `turn/end` (`Inbox.returnClaims`, new in
   * 0.3.0-rc.1). Left there, the next turn would consume the sentinel as an
   * ordinary prompt and append an empty user message.
   *
   * Removal is by this operation's own message id, so the `next-step` steering
   * list and any prompt the user sent are untouched: a full `clear()` would
   * delete work nobody asked to lose. Called once the loop is at rest, and
   * skipped for a disposed agent, whose Session is already gone.
   *
   * @param agent - agent the operation was started for.
   * @param operation - the operation whose command is returning.
   */
  const dropOwnSentinel = (agent: Agent, operation: Operation): void => {
    if (operation.mode === 'restore' || disposed.has(agent)) return
    // A retry's own message is real content, so a claim that was returned after
    // a failure before its step must be removed as well — left in the queue it
    // would be consumed by the user's next turn and answered twice.
    agent.inbox.remove(operation.id as never)
  }

  /**
   * The reason a retraction may no longer start, or undefined when it may.
   *
   * The read-only pre-flight is the one `await` between claiming the operation
   * and queueing its wake, so every fact it was granted on has to be re-read
   * afterwards: the target may have left the surface, a prompt or steering may
   * have arrived (the user's message keeps priority — the click is refused and
   * nothing is retracted), the loop may have started answering, or the
   * operation may have lost its slot.
   *
   * @param agent - agent the operation belongs to.
   * @param operation - the operation whose preconditions are re-checked.
   * @returns the refusal text, or undefined when the wake may be queued.
   */
  const staleReason = (agent: Agent, operation: Operation): string | undefined => {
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
   * Wait for this operation's own turn to close, then let the driver retire it.
   *
   * The settlement point is the operation's **own** `turn/end` (or disposal), which
   * is the fact the command is accountable for. The one-macrotask drain after it
   * is cosmetic — an immediate second click should not read "still answering" —
   * and it is deliberately bounded: a turn the Session runs next (a user's
   * message, a goal round) must never hold this command.
   *
   * @param agent - agent the operation belongs to.
   * @param operation - the operation to wait for.
   */
  const settleOnOwnTurn = async (agent: Agent, operation: Operation): Promise<void> => {
    await Promise.race([operation.settled, operation.closed])
    await Promise.race([
      agent.whenIdle().catch(() => {}),
      new Promise<void>((resolve) => { setTimeout(resolve, 0) }),
    ])
  }

  /**
   * Run one retry: pre-flight the file restore, then let the loop's own turn
   * carry the original content.
   *
   * The message is built from the durable log, so the images and file references
   * are the same objects the original message carried and nothing travels over
   * the wire. `agent/pre-step` recognises it by id, `agent/request` writes the
   * replacement, and the loop then appends the message and makes **one** request.
   *
   * @param agent - agent whose conversation is regenerated.
   * @param operation - the owning operation.
   * @param restore - whether the click also asked to put the files back.
   * @returns the command result.
   */
  const runRetry = async (agent: Agent, operation: Operation, restore: boolean): Promise<CommandResult> => {
    if (restore) {
      const planned = await planRange(agent, operation.target)
      if (!planned.ok) return { kind: 'error', text: planned.text }
      const refusal = strictRefusal(planned.plan)
      if (refusal !== undefined) return { kind: 'error', text: refusal }
      operation.plan = planned.plan
    }
    const message = retryMessageFor(agent, operation.target, operation.id)
    if (message === undefined) {
      return { kind: 'error', text: `redo: message ${String(operation.target)} has no content to send again` }
    }
    // Re-check everything the synchronous prologue granted before asking the loop
    // for a turn: the pre-flight above is the only window in which another input
    // can have changed the answer.
    const stale = staleReason(agent, operation)
    if (stale !== undefined) return { kind: 'error', text: stale }
    operation.stage = 'queued'
    try {
      agent.followup(message)
    } catch (error: unknown) {
      operation.stage = 'done'
      return {
        kind: 'error',
        text: `redo: cannot start the retry: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    await settleOnOwnTurn(agent, operation)
    operation.stage = 'done'
    const outcome = operation.outcome
    if (outcome?.kind === 'success' && !isOnSurface(agent, operation.id)) {
      // The replacement was written but the loop never admitted the new message
      // (a provider or prompt-assembly failure after the hook). The conversation
      // is retracted and nothing was sent, so the command says exactly that and
      // the panel hands the text back instead of claiming a regeneration.
      return { kind: 'error', text: RETRY_NOT_ADMITTED }
    }
    return outcome ?? {
      kind: 'error',
      text: 'redo: the retry turn ended before the replacement could be written; nothing was retracted',
    }
  }

  /**
   * Run one retraction: pre-flight any file restore, then borrow one loop turn
   * and write the replacement from its request hook.
   *
   * The operation already owns the agent; this only carries out its plan. The
   * pre-flight happens **before** the loop is asked for a turn, so a refusal
   * that needs no write costs no event, and the plan the user was shown is
   * exactly the plan the request hook applies.
   *
   * @param agent - agent whose conversation is retracted.
   * @param operation - the owning operation.
   * @param restore - whether the click also asked to put the files back.
   * @returns the command result.
   */
  const runRetraction = async (agent: Agent, operation: Operation, restore: boolean): Promise<CommandResult> => {
    if (restore) {
      const planned = await planRange(agent, operation.target)
      if (!planned.ok) return { kind: 'error', text: planned.text }
      const refusal = strictRefusal(planned.plan)
      if (refusal !== undefined) return { kind: 'error', text: refusal }
      operation.plan = planned.plan
    }
    // Re-check everything the synchronous prologue granted before asking the
    // loop for a turn: the read-only pass above is the only window in which
    // another input can have changed the answer.
    const stale = staleReason(agent, operation)
    if (stale !== undefined) return { kind: 'error', text: stale }
    operation.stage = 'queued'
    try {
      agent.followup(sentinelMessage(operation.id))
    } catch (error: unknown) {
      operation.stage = 'done'
      return {
        kind: 'error',
        text: `redo: cannot start the retraction: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    // The loop runs the turn synchronously enough that the replacement is in
    // the log before this Turn closes; racing the outcome against **this turn's**
    // own `turn/end` makes a turn that never reached the hook (a missing model
    // route, a disposed agent) report a miss instead of hanging the command —
    // and, unlike `whenIdle()`, it cannot wait for a later turn nobody asked for.
    await settleOnOwnTurn(agent, operation)
    operation.stage = 'done'
    return operation.outcome ?? {
      kind: 'error',
      text: 'redo: the retraction turn ended before the replacement could be written; nothing was retracted',
    }
  }

  /**
   * Run one restore-only click on the agent's non-turn maintenance boundary.
   *
   * Restore-only touches the workspace without touching the conversation, so it
   * must not interleave with a turn that is writing files. The public
   * `Agent.runMaintenance` is the supported seam: it claims the agent
   * synchronously, throws when a turn or another maintenance task already owns
   * it, opens no turn, and replays waking input submitted meanwhile. Passing its
   * signal down lets a disposal stop the pass between paths.
   *
   * @param agent - agent owning the Session.
   * @param operation - the owning operation.
   * @returns the command result.
   */
  const runRestoreOnly = async (agent: Agent, operation: Operation): Promise<CommandResult> => {
    let running: Promise<RestoreRun>
    try {
      running = agent.runMaintenance(async (signal) => await restoreRange(agent, operation.target, signal))
    } catch {
      // `runMaintenance` throws synchronously exactly when work owns the agent.
      return {
        kind: 'error',
        text: 'redo: the session just started work; restore the files once it is idle',
      }
    }
    let restored: RestoreRun
    try {
      restored = await running
    } catch (error: unknown) {
      return {
        kind: 'error',
        text: `redo: the file restore stopped: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return restored.ok ? { kind: 'success', text: restored.text } : { kind: 'error', text: restored.text }
  }

  // The client half calls this; the human never types it, and it is the only
  // place a destructive operation can start. It writes no event of its own: the
  // loop opens the turn, and the replacement lands from `agent/request` inside
  // it.
  ctx.effect(() => ctx.commands.register({
    name: 'redo',
    description: 'Retract this message and everything after it, permanently',
    input: { hint: '<message seq> [files|restore]' },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const parsed = parseRedoCommand(invocation.rawInput)
      if (parsed === undefined) return { kind: 'error', text: `redo: usage ${USAGE}` }
      const agent = invocation.agent
      // Everything down to `operations.set` is one synchronous claim. A
      // destructive click that arrives while another owns the agent is refused
      // here — explicitly, and before any disk read — rather than queued behind
      // a registration the first click is about to write.
      if (operations.has(agent)) {
        return { kind: 'error', text: 'redo: another redo operation is already running in this session; try again in a moment' }
      }
      const why = refusalOf(agent, parsed.target)
      if (why !== undefined) return { kind: 'error', text: `redo: ${REFUSAL_SHOWN[why]}` }
      // Every variant is destructive and none can be undone by another append,
      // so they stay out of a turn that is still writing.
      if (agent.status !== 'idle') {
        return { kind: 'error', text: 'redo: the session is still answering; try again once the turn has ended' }
      }
      if (parsed.kind !== 'files') {
        // A queued prompt owns the next turn, and the loop claims one
        // `next-turn` message per turn: a retraction or retry in front of it would
        // either swallow it or act on a later turn than the user picked.
        if (agent.inbox.nextTurn.length > 0) {
          return { kind: 'error', text: 'redo: another message is already queued; try again once it has been sent' }
        }
        if (agent.inbox.nextStep.length > 0) {
          return { kind: 'error', text: 'redo: the session has queued steering; try again once it has been consumed' }
        }
      }
      const mode: Operation['mode'] = parsed.kind === 'files'
        ? 'restore'
        : parsed.kind === 'retry' ? 'retry' : 'retract'
      const operation = beginOperation(mode, parsed.target)
      operations.set(agent, operation)
      activeBySession.set(agent.session.id, operation)
      try {
        // Restore-only: put these Turns' files back and leave the conversation
        // as it is. Nothing else happens — Cline's "Restore Files", Claude
        // Code's "Restore code".
        if (parsed.kind === 'files') return await runRestoreOnly(agent, operation)
        // Regeneration: the Host retracts and re-sends the target's own durable
        // content inside one turn, so no client-side queue decision stands
        // between the click and the Host's own admission.
        if (parsed.kind === 'retry') return await runRetry(agent, operation, parsed.restore)
        return await runRetraction(agent, operation, parsed.restore)
      } finally {
        // Compare-and-delete: a newer operation's slot is never dropped here.
        // The queued wake is removed by this operation's own message id only,
        // and only once the loop is at rest, so the user's queue is untouched.
        releaseOperation(agent, operation)
        if (activeBySession.get(agent.session.id) === operation) activeBySession.delete(agent.session.id)
        dropOwnSentinel(agent, operation)
      }
    },
  }), 'dsh-redo: redo command')

  // `prepend` for the same reason as the request hook below: a listener that
  // returns without `next()` vetoes every later one, so a sentinel this plugin
  // never sees would be admitted as an ordinary user message and cost a model
  // call. Registered first, this listener always continues the chain for a batch
  // that carries user input. Boundary: another plugin that registers `prepend`
  // *after* this one is unshifted ahead of it and can still preempt; that
  // ordering is not claimed as supported.
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    // This Turn is watched from its first step: only such a Turn may later
    // claim "no tool ran, so nothing changed" through an empty index.
    const observed = observedTurns.get(agent.session.id) ?? new Set<number>()
    observed.add(turn)
    observedTurns.set(agent.session.id, observed)
    agentsOf.set(agent.session.id, agent)
    const operation = operations.get(agent)
    // Only an operation that has actually queued its wake may claim this turn.
    // An operation still in its read-only pass must not be finished by a turn
    // that belongs to a user message.
    const awaiting = operation !== undefined
      && (operation.mode === 'retract' || operation.mode === 'retry')
      && operation.stage === 'queued'
      ? operation
      : undefined
    if (awaiting !== undefined) {
      const claimed = messages.find(message => message.id === awaiting.id)
      if (claimed !== undefined) {
        const rival = messages.find(message => (
          message !== claimed && (message.source as { kind?: unknown }).kind !== 'runtime-context'
        ))
        if (rival !== undefined) {
          // A human message raced this operation into the same batch: it owns
          // the turn. Every plugin-internal sentinel in the batch is dropped —
          // not only this operation's — and the user's messages run untouched,
          // so a click can never swallow a message the user just sent and a
          // leftover wake can never be admitted as ordinary input.
          //
          // The batch is edited **in place** and the chain continues. Returning
          // an `enter` decision here would make this plugin the author of a
          // user's turn: the loop's default decision (which appends the
          // assembled runtime-context messages) would be skipped, and every
          // `agent/pre-step` listener registered after this one — context,
          // policy, archived-session gates — would never run.
          //
          // Source basis: `ReactLoopInbox.claim` returns *all* `next-step`
          // messages plus at most one `next-turn` message
          // (agent-loop/src/inbox.ts:201-207), so one batch can carry steering
          // from an earlier failed retraction alongside this wake. Our own code
          // never enqueues a sentinel to `next-step`, and the command refuses to
          // start while `nextTurn` is non-empty, so two *reachable* sentinels
          // cannot share a batch today; the filter is still stated as an
          // invariant rather than relying on that being true forever.
          finishOperation(awaiting, {
            kind: 'error',
            text: awaiting.mode === 'retry'
              ? 'redo: a new message was sent first, so this message was not regenerated'
              : 'redo: a new message was sent first, so nothing was retracted',
          })
          const kept = messages.filter(message => message !== claimed && !isInternalSentinel(message))
          messages.splice(0, messages.length, ...kept)
          return next()
        }
        awaiting.stage = 'admitted'
        awaiting.turn = turn
        if (awaiting.mode === 'retry') {
          // A retry's own message is real user content: it is admitted like any
          // other prompt, with the loop's own decision (and its runtime context)
          // intact. Only the request hook below rewinds; this listener must not
          // take over the step's decision, because that would skip every
          // pre-step policy registered after this plugin.
          plans.set(agent, { kind: 'retry', turn, step, operation: awaiting })
          return next()
        }
        plans.set(agent, { kind: 'retract', turn, step, operation: awaiting })
        // The sentinel is the only input this turn may see. Context the batch
        // carried describes the conversation being retracted, and the loop's
        // own default decision would also append the freshly assembled prompt
        // sections — both would come back from the dead with the next request.
        return { kind: 'enter', messages: [claimed] }
      }
      // Another wake claimed this turn first, so this batch is not ours. The
      // loop settles that claim at `step/start`, so the wake is gone; the
      // command reports the miss and the user's messages in the batch still run.
      finishOperation(awaiting, {
        kind: 'error',
        text: awaiting.mode === 'retry'
          ? 'redo: another turn started before the retry could run; nothing was retracted'
          : 'redo: another turn started before the retraction could run; nothing was retracted',
      })
    }
    // A sentinel no live operation owns is residue: the operation ended before
    // this wake claimed it (a failure before the step opened returns the claim
    // to the queue) and the command has not retired it yet. Admitting it would
    // append an empty user message and spend the turn on it, so it is dropped
    // here — only this plugin's own sentinel: user input in the same batch runs.
    //
    // Same rule as above: a batch that still carries user input is edited in
    // place and handed back to the chain, so this plugin never becomes the
    // author of a user's turn. Only a batch made purely of internal residue is
    // decided here, and it enters with no messages, which ends the turn without
    // a model call.
    const kept = messages.filter(message => !isInternalSentinel(message))
    if (kept.length !== messages.length) {
      if (kept.length === 0) return { kind: 'enter', messages: [] }
      messages.splice(0, messages.length, ...kept)
      return next()
    }
    return next()
  }, { prepend: true })

  // `prepend` and calling `next()` ourselves are both load-bearing. Cordis runs
  // a waterfall in registration order and a listener that returns without
  // calling `next()` vetoes every listener registered after it — the shipped
  // `fs-observation-policy` occupies its slot exactly that way. Registered last,
  // the retraction takeover was silently skipped by such a listener: the
  // sentinel landed as a user message, the model was called once more, and the
  // command errored with "the retraction turn ended before the replacement
  // could be written". Registered first, this listener always continues the
  // chain, then writes the replacement and cancels whatever the downstream
  // answered — or threw.
  //
  // Boundary: another plugin that registers `prepend` *after* this one is
  // unshifted ahead of it and can still veto the chain. The supported order is
  // "ahead of every request listener composed before this plugin"; arbitrary
  // prepend combinations are not claimed.
  ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    const plan = plans.get(agent)
    if (plan === undefined || plan.turn !== turn || plan.step !== step) return next()
    plans.delete(agent)

    /**
     * Apply the pre-flighted file restore, if this operation has one.
     *
     * One implementation for both modes: the strictness, the self-write marking
     * and the refusal text are the same facts, and a second copy is how the two
     * paths would drift apart.
     *
     * @param operation - the owning operation.
     * @returns the summary text, or the refusal that must stop the operation.
     */
    const applyPreflight = async (operation: Operation): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly text: string }> => {
      if (operation.plan === undefined) return { ok: true, text: '' }
      // This Turn writes files through the restore, and those writes are not in
      // its capture set. Mark it so its record can never claim "nothing changed".
      const written = selfWrittenTurns.get(agent.session.id) ?? new Set<number>()
      written.add(turn)
      selfWrittenTurns.set(agent.session.id, written)
      const report = await applyRestorePlan(operation.plan, {
        config: snapshotStore as StoreConfig,
        overwrite: true,
      }).catch((error: unknown) => {
        throw new Error(`redo: the file restore stopped: ${error instanceof Error ? error.message : String(error)}`)
      })
      const text = formatRestoreSummary({
        restored: report.restored.length,
        removed: report.removed.length,
        skipped: report.skipped.length,
      })
      if (report.skipped.length === 0 && report.stopped === undefined) return { ok: true, text }
      // The pre-flight said yes and the disk said no — or a cancellation stopped
      // the pass halfway. Neither may leave the conversation rewritten over files
      // it could not put back, so this refuses with the counts it reached.
      const why = report.stopped === 'cancelled'
        ? 'the restore was cancelled before every path was handled'
        : describeSkips(report.skipped)
      logger.warn(`redo: turn ${String(operation.plan.turn)} restore of ${agent.session.id}: ${why}`)
      return { ok: false, text: `${text}; ${why}` }
    }

    /** Whether the operation may still write, and why not. */
    const denied = (operation: Operation): string | undefined => {
      if (operations.get(agent) !== operation || disposed.has(agent)) {
        return `redo: the ${operation.mode === 'retry' ? 'retry' : 'retraction'} lost ownership of the session before it could write; nothing was retracted`
      }
      const why = refusalOf(agent, operation.target)
      return why === undefined ? undefined : `redo: ${REFUSAL_SHOWN[why]}`
    }

    /** Close this dedicated turn: `prepareRequest` checks the signal one line later. */
    const cancel = (): void => {
      agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
    }

    // Resolve the downstream answer once, for both modes: a request config, a
    // skipped chain, or a throw. The retraction completes whatever it did; the
    // retry only writes if the downstream agreed.
    const resolved = await next().then(
      (config) => ({ ok: true as const, config }),
      (error: unknown) => ({ ok: false as const, error }),
    )

    if (plan.kind === 'retry') {
      const operation = plan.operation
      /** Give up without touching the conversation, then close the turn. */
      const surrender = (text: string): void => {
        finishOperation(operation, { kind: 'error', text })
        cancel()
      }
      const before = denied(operation)
      if (before !== undefined) {
        surrender(before)
        if (!resolved.ok) throw resolved.error
        return resolved.config
      }
      const restored = await applyPreflight(operation).catch((error: unknown) => {
        surrender(error instanceof Error ? error.message : String(error))
        throw error
      })
      if (!restored.ok) {
        // Nothing was written yet, so the conversation is intact: refuse here
        // rather than retract and then fail to send.
        surrender(restored.text)
        if (!resolved.ok) throw resolved.error
        return resolved.config
      }
      if (!resolved.ok) {
        // The downstream request chain refused before anything was written: the
        // message would never be admitted, so the rewind must not run either.
        finishOperation(operation, {
          kind: 'error',
          text: `redo: the request could not be prepared (${resolved.error instanceof Error ? resolved.error.message : String(resolved.error)}); nothing was retracted`,
        })
        throw resolved.error
      }
      // Another await has passed: re-check before the replacement lands.
      const late = denied(operation)
      if (late !== undefined) {
        surrender(late)
        return resolved.config
      }
      let seq: SessionSeq
      try {
        seq = rewind(agent, operation.target, turn, step)
      } catch (error: unknown) {
        // The rewind failed after the request chain agreed. Cancelling keeps the
        // new message from being appended as a duplicate of the old one.
        surrender(`redo: ${error instanceof Error ? error.message : String(error)}`)
        return resolved.config
      }
      finishOperation(operation, {
        kind: 'success',
        sourceEventSeq: seq,
        text: restored.text === ''
          ? `redo: regenerating from ${String(operation.target)}`
          : `${restored.text}; regenerating from ${String(operation.target)}`,
      })
      // No cancel: this turn is the one that makes the new request. The loop
      // appends the message after this hook returns, which is exactly the order
      // the replacement needs (it must shadow the old span, not the new message).
      return resolved.config
    }

    const operation = plan.operation
    /** Resume the chain's answer, or rethrow the failure the downstream reported. */
    const resume = () => {
      if (!resolved.ok) throw resolved.error
      return resolved.config
    }
    /** Abandon the operation with a readable result, then close the turn. */
    const abandon = (text: string): void => {
      finishOperation(operation, { kind: 'error', text })
      cancel()
    }
    const beforeDisk = denied(operation)
    if (beforeDisk !== undefined) {
      abandon(beforeDisk)
      return resume()
    }
    let restoreText = ''
    const restored = await applyPreflight(operation).catch((error: unknown) => {
      abandon(error instanceof Error ? error.message : String(error))
      throw error
    })
    if (!restored.ok) {
      abandon(restored.text)
      return resume()
    }
    restoreText = restored.text
    // The file apply was another await: re-check before the replacement lands.
    const beforeWrite = denied(operation)
    if (beforeWrite !== undefined) {
      abandon(beforeWrite)
      return resume()
    }
    let seq: SessionSeq
    try {
      seq = rewind(agent, operation.target, turn, step)
    } catch (error: unknown) {
      abandon(`redo: ${error instanceof Error ? error.message : String(error)}`)
      return resume()
    }
    finishOperation(operation, {
      kind: 'success',
      sourceEventSeq: seq,
      text: restoreText === '' ? `redo: retracted from ${String(operation.target)}` : restoreText,
    })
    // Cancel the turn the loop opened for the sentinel: `prepareRequest` checks
    // the signal on its next line, so the sentinel is never appended, no request
    // header is written, no model call is made, and the turn closes `aborted`.
    cancel()
    return resume()
  }, { prepend: true })

  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent)
    plans.delete(agent)
    const capture = captures.get(agent)
    if (capture !== undefined) {
      captures.delete(agent)
      // A disposed session never reaches its index publication; stop protecting
      // copies that can no longer be referenced.
      ledger?.forget(capture)
    }
    if (agentsOf.get(agent.session.id) === agent) agentsOf.delete(agent.session.id)
    // Settle the command rather than let it wait for a turn that can no longer
    // run; the slot itself is retired by the command's own compare-and-delete.
    const operation = operations.get(agent)
    if (operation === undefined) return
    finishOperation(operation, { kind: 'error', text: 'redo: the session closed before the retraction ran; nothing was retracted' })
  })

  // Record every Turn's state when it ends, whether or not a file tool wrote in
  // it. Every tool that wrote has settled by then, so the index describes the
  // whole Turn; a Turn with no captures still gets a record stating what its
  // tools could have changed, which is what makes a plain span provable instead
  // of "missing". The capture moves from open to closing synchronously inside the
  // ledger, and the index write is queued on the Session's chain at the same
  // moment, which keeps its copies protected and a concurrent range read honest.
  ctx.on('session/event', (session, event) => {
    // The Session's own boundaries say which Turn a later write belongs to, and
    // which Turn a write that arrives too late belonged to. Both facts are read
    // from the log rather than from this plugin's pre-step, so a Turn entered by
    // another listener is still attributed correctly.
    if (event.type === 'turn/start') {
      openTurnBySession.set(session.id, event.data.turn)
      return
    }
    if (event.type !== 'turn/end') return
    const turn = event.data.turn
    openTurnBySession.delete(session.id)
    closedTurnBySession.set(session.id, turn)
    // The operation that opened this turn settles on **its** boundary, so a
    // command never waits for a user message or goal round that happens to run
    // next in the same Session. A turn that failed *before* the step opened never
    // reached `agent/pre-step`, so it has no turn bound yet: while the operation
    // is still only queued, the next `turn/end` is the turn its wake caused —
    // nothing else can be running, because the command refused to queue in front
    // of a busy Session or a message already waiting.
    const active = activeBySession.get(session.id)
    const ours = active !== undefined
      && (active.turn === turn || (active.turn === undefined && active.stage === 'queued'))
    if (active !== undefined && ours) {
      active.close()
      if (activeBySession.get(session.id) === active) activeBySession.delete(session.id)
    }
    const observed = observedTurns.get(session.id)?.delete(turn) ?? false
    const selfRestored = selfWrittenTurns.get(session.id)?.delete(turn) ?? false
    const runs = executionsByTurn.get(session.id)
    const executions = runs?.get(turn)
    runs?.delete(turn)
    if (runs !== undefined && runs.size === 0) executionsByTurn.delete(session.id)
    // Only executions that never touched `ctx.fs` can have changed a file this
    // store cannot see; those names are what makes a mixed file-tool/shell Turn
    // honestly incomplete instead of a clean restore.
    const opaque: string[] = []
    for (const execution of executions ?? []) {
      if (execution.visible) continue
      if (!opaque.includes(execution.name)) opaque.push(execution.name)
    }
    // A Turn this plugin did not watch from its first step, or that ran a tool
    // whose writes are invisible here, is unknown: a write the plugin never saw
    // must not be certified as absent.
    const coverage: TurnCoverage = {
      observedFromStart: observed,
      opaqueTools: opaque,
      selfRestored,
      lateWrites: false,
    }
    let capture: TurnCapture | undefined
    for (const [candidate, recorder] of captures) {
      if (candidate.session !== session) continue
      if (!recorder.matches(session.id, turn)) continue
      capture = recorder
      captures.delete(candidate)
      break
    }
    // A read-only process writes no index at all: an empty record would certify a
    // Turn whose writes it could not see, and a capture cannot be published.
    if (ledger === undefined || fs === undefined || !writesSnapshots) return
    const owned = ledger
    let recorded: Promise<void>
    if (capture !== undefined) {
      const recorder = capture
      recorded = owned.publish(recorder, coverage).then(
        () => { /* committed: the index now protects the copies */ },
        (error: unknown) => {
          logger.warn(`redo: cannot store the snapshot of turn ${turn}: ${String(error)}`)
        },
      )
    } else {
      recorded = recordEmptyTurn(snapshotStore as StoreConfig, session.id, turn, coverage).then(
        () => { /* committed */ },
        (error: unknown) => {
          logger.warn(`redo: cannot record turn ${turn}: ${String(error)}`)
        },
      )
    }
    // Retention runs after the write, never on the write path: a sweep that
    // deleted an index a rewind was about to read would break the button during
    // the Turn the user is most likely to retract.
    void recorded.then(async () => {
      await owned.sweep(settings)
    }).catch((error: unknown) => {
      logger.warn(`redo: retention sweep failed: ${String(error)}`)
    })
  })

  // One sweep at load, so a long-idle home is bounded before any Turn runs.
  if (ledger !== undefined && writesSnapshots) {
    void ledger.sweep(settings).then((report) => {
      if (report.expiredTurns + report.agedTurns + report.orphanCopies === 0) return
      logger.info(
        `redo: retention swept ${String(report.expiredTurns)} old and ${String(report.agedTurns)} aged turns,`
        + ` ${String(report.orphanCopies)} unreferenced copies`,
      )
    }).catch((error: unknown) => {
      logger.warn(`redo: retention sweep failed: ${String(error)}`)
    })
  }
}
