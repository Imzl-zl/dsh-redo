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
 * - **Retry.** The client sends an ordinary prompt whose request id carries
 *   `redo:<target>:<uuid>`, so `agent/pre-step` recognises the rewind from the
 *   message the loop just claimed. The prompt text itself is the regenerated
 *   message.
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

import { readSnapshotRange, sweepRetention, TurnCapture } from './record.ts'
import {
  applyRestorePlan, mergeSnapshots, planRestore,
  type RestorePlan, type RestoreReport, type SkipReason, type SkippedPath,
} from './restore.ts'
import type { StoreConfig } from './snapshot.ts'
import { RETRACT_HOOK, formatRestoreSummary, REDO_PREFIX } from './protocol.ts'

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
 * The target seq as the client mints it: digits, then the uuid fence.
 *
 * Digits only on purpose. `Number()` would accept `''` as 0, `'0x10'` as 16,
 * and `'1e3'` as 1000, so a malformed request id could name a seq the human
 * never asked for — and 0 is the protected session head, which turns a junk
 * id into a host error instead of a no-op.
 */
const REDO_REQUEST_ID = /^(\d+):/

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
const USAGE = '/redo <message seq> [files|restore]'

/** One pending rewind, recorded at pre-step and consumed at request. */
type RedoPlan =
  /** The user's own retried prompt carries the rewind. */
  | { readonly kind: 'send'; readonly turn: number; readonly step: number; readonly target: number }
  /** The sentinel the command queued for one retraction. */
  | { readonly kind: 'retract'; readonly turn: number; readonly step: number; readonly retraction: Retraction }

/** One retraction the command is waiting for. */
interface Retraction {
  /** Message id of the sentinel that wakes the loop, minted once per command run. */
  readonly id: string
  /** Session seq of the message being retracted. */
  readonly target: number
  /**
   * The pre-flighted restore, or undefined when the click did not ask for one.
   *
   * Decided **before** the command asked the loop for a turn, so a restore that
   * cannot happen refuses the click without leaving an empty `aborted` turn in
   * the log. Its presence is also what says the retraction restores files, so
   * there is no second flag to keep in step with it.
   */
  readonly plan: RestorePlan | undefined
  /** Settles when the retraction turn ran, or when the command must give up on it. */
  readonly settled: Promise<CommandResult>
  /** Record the outcome once; a later call cannot change it. */
  readonly finish: (result: CommandResult) => void
  /** The recorded outcome, once there is one. */
  outcome: CommandResult | undefined
}

/**
 * Start one retraction and hand back the promise its command awaits.
 * @param target - seq of the message being retracted.
 * @param plan - the pre-flighted file restore, when the click asked for one.
 * @returns the retraction, with its sentinel id already minted.
 */
function beginRetraction(target: number, plan: RestorePlan | undefined): Retraction {
  let resolve: (result: CommandResult) => void = () => {}
  const retraction: Retraction = {
    id: randomUUID(),
    target,
    plan,
    settled: new Promise<CommandResult>((settle) => { resolve = settle }),
    outcome: undefined,
    finish(result) {
      // One settle, one answer: the pre-step hook can abandon a retraction that
      // the request hook then still reaches, and the command must not flip.
      if (retraction.outcome !== undefined) return
      retraction.outcome = result
      resolve(result)
    },
  }
  return retraction
}

/**
 * Build the sentinel message that asks the loop for a retraction turn.
 * @param retraction - the retraction this message wakes.
 * @returns a user message the loop claims, enters with, and then never appends.
 */
function sentinelMessage(retraction: Retraction): UserMessage {
  return {
    // The id doubles as the sentinel's identity check at pre-step and as the
    // inbox-uniqueness key, so it is minted per run rather than reused.
    id: retraction.id as never,
    role: 'user',
    content: [],
    source: { kind: SENTINEL_KIND } as unknown as UserMessage['source'],
  }
}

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
  conflict: 'changed since the turn',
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
 * Read the redo target out of a message source.
 *
 * Only the target rides the request id. The file restore is not a second flag
 * here on purpose: it belongs to `/redo <seq> files`, which pre-checks and then
 * applies, and it must not exist in a laxer form on this path.
 *
 * @param source - the claimed message's producer source.
 * @returns the target seq, or undefined for an ordinary prompt.
 */
function redoTarget(source: unknown): { readonly target: number } | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const record = source as { kind?: unknown; rpcId?: unknown }
  if (record.kind !== 'user' || typeof record.rpcId !== 'string') return undefined
  if (!record.rpcId.startsWith(REDO_PREFIX)) return undefined
  const match = REDO_REQUEST_ID.exec(record.rpcId.slice(REDO_PREFIX.length))
  if (match === null) return undefined
  const parsed = Number(match[1])
  if (!Number.isSafeInteger(parsed)) return undefined
  return { target: parsed }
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
 * Parse the `/redo` argument.
 *
 * The client calls this command; the human never types it. The extra words are
 * part of that call, not a user-facing grammar:
 *
 * - `files` retracts the conversation **and** puts the workspace back, so the
 *   two facts never disagree;
 * - `restore` restores the files **without** touching the conversation — the
 *   "the code broke but the discussion was useful" case that Cline calls
 *   Restore Files and Claude Code calls Restore code.
 *
 * @param rawInput - command text after the verb, verbatim.
 * @returns the requested action, or undefined when malformed.
 */
function parseRedoCommand(rawInput: string): RedoCommand | undefined {
  const match = /^(\d+)(?:\s+(files|restore))?$/u.exec(rawInput.trim())
  if (match === null) return undefined
  const target = Number(match[1])
  if (!Number.isSafeInteger(target)) return undefined
  if (match[2] === 'restore') return { kind: 'files', target }
  return { kind: 'retract', target, restore: match[2] === 'files' }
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
 * Install the redo command, the retraction hooks, and the snapshot recorder.
 * @param ctx - host context carrying the agent registry, the command registry,
 *   and the filesystem whose write intents drive snapshots.
 * @param config - user settings from the profile; absent means the defaults.
 */
export function apply(ctx: Context, config?: Config): void {
  const settings = resolveConfig(config)
  const plans = new WeakMap<Agent, RedoPlan>()
  const retractions = new WeakMap<Agent, Retraction>()

  const store = storeConfig(ctx, settings)
  const captures = new Map<Agent, TurnCapture>()
  /** The Turn currently open for each agent, so a write knows which Turn it belongs to. */
  const openTurns = new WeakMap<Agent, number>()
  const logger = ctx.logger ?? console
  // Narrowed once here: `store` is a `const`, so this alias keeps the guards
  // below honest without a non-null assertion at every use.
  const snapshotStore = store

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
    return created
  }

  const fs = serviceOf(ctx, 'fs') as { processPath(target: unknown): string } | undefined
  if (snapshotStore !== undefined && fs !== undefined) {

    // The actor is the `ToolExecution`; map it back to the agent that owns the
    // open Turn. `weakly` so a finished execution does not pin its agent.
    const owners = new WeakMap<object, Agent>()

    /**
     * Capture a path about to be written, if it belongs to an agent's Turn.
     *
     * The capture is awaited: `next()` only returns the write *decision*, and
     * the tool performs the write after this waterfall settles. A capture that
     * merely started would race the write and capture the new bytes instead of
     * the old ones, which silently turns a restore into a no-op.
     *
     * @param target - the resolved target the tool is about to mutate.
     * @param actor - the tool execution, when the write came from one.
     * @returns once the captured bytes are on disk.
     */
    const capture = async (target: { readonly targetKey: string }, actor: object | undefined): Promise<void> => {
      const agent = actor === undefined ? undefined : owners.get(actor)
      if (agent === undefined) return
      const open = openTurns.get(agent)
      if (open === undefined) return
      let absolute: string
      try {
        absolute = fs.processPath(target as never)
      } catch {
        // A target this backend cannot name in the host's world is not a file
        // this store can restore; leaving it uncaptured is the honest answer.
        return
      }
      const recorder = captureFor(agent, open)
      recorder.capture(absolute)
      await recorder.settled()
    }

    // `prepend` is load-bearing: the shipped `fs-observation-policy` occupies
    // this same single decision slot and never calls `next()`, so a listener
    // registered after it would not run at all.
    ctx.on('fs/write-intent', async (target, actor, next) => {
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })
    ctx.on('fs/edit-intent', async (target, actor, next) => {
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })
    ctx.on('fs/delete-intent', async (target, actor, next) => {
      const intent = await next()
      await capture(target, actor)
      return intent
    }, { prepend: true })

    // Bind each execution to its agent before the tool body runs, which is the
    // only place the `ToolExecution` object is guaranteed to carry one.
    ctx.on('tools/pre-execute', async (exec, next) => {
      const agent = exec.agent
      if (agent !== undefined) owners.set(exec, agent)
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
    if (snapshotStore === undefined) {
      return { ok: false, text: 'redo: file snapshots are unavailable on this host' }
    }
    const turn = turnOf(agent, target)
    if (turn === undefined) {
      return { ok: false, text: `redo: message ${String(target)} is not inside a turn` }
    }
    const snapshots = await readSnapshotRange(snapshotStore, agent.session.id, turn)
    const merged = mergeSnapshots(snapshots)
    if (merged === undefined) {
      // Overwhelmingly the shell case: a Turn whose files were changed by a
      // terminal command has no snapshot at all, because this plugin only sees
      // file-tool intents. Say that instead of reporting a clean restore.
      return {
        ok: false,
        text: `redo: turn ${String(turn)} has no file snapshots; files changed by terminal commands cannot be restored`,
      }
    }
    return { ok: true, plan: await planRestore(merged, snapshotStore) }
  }

  /**
   * The refusal a strict restore owes the user, or undefined when it can run.
   *
   * Strict means "all or nothing": a path that is already known to be
   * unrestorable must refuse the retraction before anything is written, so the
   * conversation and the workspace can never end up describing different
   * histories.
   *
   * @param plan - the pre-flighted restore.
   * @returns the refusal text, or undefined when every path can be acted on.
   */
  const strictRefusal = (plan: RestorePlan): string | undefined => {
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
   *
   * @param agent - agent owning the Session.
   * @param target - session seq of the message whose Turns are restored.
   * @returns the applied report or the refusal text.
   */
  const restoreRange = async (agent: Agent, target: number): Promise<RestoreRun> => {
    const planned = await planRange(agent, target)
    if (!planned.ok) return planned
    const report = await applyRestorePlan(planned.plan, {
      config: snapshotStore as StoreConfig,
      overwrite: true,
    })
    const text = formatRestoreSummary({
      restored: report.restored.length,
      removed: report.removed.length,
      skipped: report.skipped.length,
    })
    if (report.skipped.length === 0) return { ok: true, report, text }
    logger.warn(`redo: turn ${String(planned.plan.turn)} restore of ${agent.session.id}: ${describeSkips(report.skipped)}`)
    return { ok: true, report, text: `${text}; ${describeSkips(report.skipped)}` }
  }

  /**
   * Every digest another Session's open Turn has already written.
   *
   * A sweep decides what to delete from the **indexes on disk**, and an open
   * Turn has no index yet — its copies exist only in memory and in the object
   * directory. Without this set, one Session finishing its Turn would collect
   * the copies a second Session's in-flight Turn just wrote, and that Session's
   * restore would then report `missing-copy` for files nobody touched.
   *
   * @returns the digests in-flight Turns still need.
   */
  const liveDigests = async (): Promise<ReadonlySet<string>> => {
    const digests = new Set<string>()
    for (const capture of captures.values()) {
      // A capture that is still reading has not recorded its side yet, though
      // its object may already be on disk; wait for it instead of guessing.
      await capture.settled()
      for (const digest of capture.capturedDigests()) digests.add(digest)
    }
    return digests
  }

  // The client half calls this; the human never types it, and it is the only
  // place a retraction can start. It writes no event of its own: the loop opens
  // the turn, and the replacement lands from `agent/request` inside it.
  ctx.effect(() => ctx.commands.register({
    name: 'redo',
    description: 'Retract this message and everything after it, permanently',
    input: { hint: '<message seq> [files|restore]' },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const parsed = parseRedoCommand(invocation.rawInput)
      if (parsed === undefined) return { kind: 'error', text: `redo: usage ${USAGE}` }
      const agent = invocation.agent
      const why = refusalOf(agent, parsed.target)
      if (why !== undefined) return { kind: 'error', text: `redo: ${REFUSAL_SHOWN[why]}` }
      // Both actions are destructive and neither can be undone by another
      // append, so they stay out of a turn that is still writing.
      if (agent.status !== 'idle') {
        return { kind: 'error', text: 'redo: the session is still answering; try again once the turn has ended' }
      }
      // Restore-only: put these Turns' files back and leave the conversation as
      // it is. Nothing else happens — Cline's "Restore Files", Claude Code's
      // "Restore code".
      if (parsed.kind === 'files') {
        const restored = await restoreRange(agent, parsed.target)
        return restored.ok
          ? { kind: 'success', text: restored.text }
          : { kind: 'error', text: restored.text }
      }
      // A queued prompt owns the next turn, and the loop claims one `next-turn`
      // message per turn: retracting in front of it would either swallow it or
      // retract a later turn than the user picked.
      if (agent.inbox.nextTurn.length > 0) {
        return { kind: 'error', text: 'redo: another message is already queued; retract once it has been sent' }
      }
      if (agent.inbox.nextStep.length > 0) {
        return { kind: 'error', text: 'redo: the session has queued steering; retract once it has been consumed' }
      }
      // Pre-flight the strict restore **before** asking the loop for a turn. A
      // refusal that needs no write costs no event at all this way; the same
      // refusal raised inside the request hook would already have opened a turn
      // whose only possible ending is an empty `aborted` one in the log.
      let plan: RestorePlan | undefined
      if (parsed.restore) {
        const planned = await planRange(agent, parsed.target)
        if (!planned.ok) return { kind: 'error', text: planned.text }
        const refusal = strictRefusal(planned.plan)
        if (refusal !== undefined) return { kind: 'error', text: refusal }
        plan = planned.plan
      }
      const retraction = beginRetraction(parsed.target, plan)
      retractions.set(agent, retraction)
      try {
        agent.followup(sentinelMessage(retraction))
      } catch (error: unknown) {
        retractions.delete(agent)
        return {
          kind: 'error',
          text: `redo: cannot start the retraction: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      // The loop runs the turn synchronously enough that the replacement is in
      // the log before `whenIdle()` resolves; racing the two makes a turn that
      // never reached the hook (a missing model route, a disposed agent) report
      // a miss instead of hanging the command.
      await Promise.race([retraction.settled, agent.whenIdle()])
      // Then let the loop close the turn it opened before reporting back: the
      // command is what the user sees as "the retraction happened", and a
      // caller that reads the log immediately should find a closed turn rather
      // than one still being torn down. `whenIdle()` resolves at once when the
      // driver already retired.
      if (retraction.outcome !== undefined) await agent.whenIdle()
      retractions.delete(agent)
      return retraction.outcome ?? {
        kind: 'error',
        text: 'redo: the retraction turn ended before the replacement could be written; nothing was retracted',
      }
    },
  }), 'dsh-redo: redo command')

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    // Every write from here on belongs to this Turn, so the fs intents can name
    // the snapshot it should land in.
    openTurns.set(agent, turn)
    const retraction = retractions.get(agent)
    if (retraction !== undefined) {
      const claimed = messages.find(message => message.id === retraction.id)
      if (claimed === undefined) {
        // Another wake claimed its turn first, so this batch is not ours. Leave
        // it exactly as the loop proposed and let the command report the miss.
        retraction.finish({ kind: 'error', text: 'redo: another turn started before the retraction could run; nothing was retracted' })
        retractions.delete(agent)
        return next()
      }
      const rival = messages.find(message => (
        message !== claimed && (message.source as { kind?: unknown }).kind !== 'runtime-context'
      ))
      if (rival !== undefined) {
        // A human message raced the retraction into the same batch: it owns the
        // turn. The sentinel is dropped and the user's message runs untouched,
        // so a click can never swallow a message the user just sent.
        retraction.finish({ kind: 'error', text: 'redo: a new message was sent first, so nothing was retracted' })
        retractions.delete(agent)
        return { kind: 'enter', messages: messages.filter(message => message !== claimed) }
      }
      plans.set(agent, { kind: 'retract', turn, step, retraction })
      // The sentinel is the only input this turn may see. Context the batch
      // carried describes the conversation being retracted, and the loop's own
      // default decision would also append the freshly assembled prompt
      // sections — both would come back from the dead with the next request.
      return { kind: 'enter', messages: [claimed] }
    }
    const explicit = messages
      .map(message => redoTarget(message.source))
      .find(parsed => parsed !== undefined)
    if (explicit !== undefined) {
      // A retry names its own target inside the prompt the user is sending, so
      // the plan carries the step the loop just proposed.
      plans.set(agent, { kind: 'send', turn, step, target: explicit.target })
    }
    return next()
  })

  ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    const plan = plans.get(agent)
    if (plan === undefined || plan.turn !== turn || plan.step !== step) return next()
    plans.delete(agent)
    // Resolve the proposed config first: whatever this listener returns is
    // discarded once the signal aborts, and `next()` is the only way to keep
    // the waterfall honest for the request this step would otherwise make.
    const config = await next()
    if (plan.kind === 'send') {
      // A retry rewinds and then lets the loop append the user's message: the
      // message is the head of the new context, so nothing is lost and nothing
      // else has to happen here.
      rewind(agent, plan.target, turn, step)
      return config
    }
    const retraction = plan.retraction
    let restoreText = ''
    if (retraction.plan !== undefined) {
      // The plan was decided before this turn existed, so apply exactly it.
      const report = await applyRestorePlan(retraction.plan, {
        config: snapshotStore as StoreConfig,
        overwrite: true,
      })
      const text = formatRestoreSummary({
        restored: report.restored.length,
        removed: report.removed.length,
        skipped: report.skipped.length,
      })
      if (report.skipped.length > 0) {
        // The pre-flight said yes and the disk said no: a retraction must never
        // leave the conversation dropped for files it could not put back, so
        // this is the one case that still falls back to refusing here.
        logger.warn(`redo: turn ${String(retraction.plan.turn)} restore of ${agent.session.id}: ${describeSkips(report.skipped)}`)
        retractions.delete(agent)
        retraction.finish({ kind: 'error', text: `${text}; ${describeSkips(report.skipped)}` })
        agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
        return config
      }
      restoreText = text
    }
    let seq: SessionSeq
    try {
      seq = rewind(agent, retraction.target, turn, step)
    } catch (error: unknown) {
      retractions.delete(agent)
      retraction.finish({
        kind: 'error',
        text: `redo: ${error instanceof Error ? error.message : String(error)}`,
      })
      agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
      return config
    }
    retractions.delete(agent)
    retraction.finish({
      kind: 'success',
      sourceEventSeq: seq,
      text: restoreText === '' ? `redo: retracted from ${String(retraction.target)}` : restoreText,
    })
    // Cancel the turn the loop opened for the sentinel: `prepareRequest` checks
    // the signal on its next line, so the sentinel is never appended, no request
    // header is written, no model call is made, and the turn closes `aborted`.
    agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
    return config
  })

  ctx.on('agent/disposed', ({ agent }) => {
    plans.delete(agent)
    captures.delete(agent)
    const retraction = retractions.get(agent)
    if (retraction === undefined) return
    retractions.delete(agent)
    retraction.finish({ kind: 'error', text: 'redo: the session closed before the retraction ran; nothing was retracted' })
  })

  // Close the Turn's capture when it ends: every tool that wrote has settled by
  // then, so the index describes the whole Turn and not a prefix of it.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    for (const [agent, capture] of captures) {
      if (agent.session !== session) continue
      if (!capture.matches(session.id, event.data.turn)) continue
      captures.delete(agent)
      void capture.close().then(async () => {
        // Retention runs after the write, never on the write path: a sweep that
        // deleted an index a rewind was about to read would break the button
        // during the Turn the user is most likely to retract.
        if (snapshotStore === undefined) return
        await sweepRetention(snapshotStore, settings, Date.now(), await liveDigests())
      }).catch((error: unknown) => {
        logger.warn(`redo: cannot store the snapshot of turn ${event.data.turn}: ${String(error)}`)
      })
    }
  })

  // One sweep at load, so a long-idle home is bounded before any Turn runs.
  if (snapshotStore !== undefined) {
    void sweepRetention(snapshotStore, settings).then((report) => {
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
