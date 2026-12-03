/**
 * dsh-redo — host half.
 *
 * Rewrites the model context in place from a chosen user message. Two entry
 * points feed it, and both end in the same append:
 *
 * - **Retry.** The client sends an ordinary prompt whose request id carries
 *   `redo:<target>:<uuid>`, so `agent/pre-step` recognises the rewind from the
 *   message the loop just claimed. Nothing else changes: the prompt text itself
 *   is the regenerated message.
 * - **Edit in the composer.** The client calls the `/redo <seq>` command, which
 *   only *arms* a target; the user then edits and sends from the composer with
 *   the identity the composer mints. The arm is a latch bound to one agent and
 *   consumed by the next claimed human prompt, within {@link ARM_TTL_MS}.
 *
 * The session is append-only, so nothing is deleted — one surface replacement
 * shadows the old message and everything the turns after it produced, and the
 * replacement node itself projects to no model message.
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
 * The armed latch is deliberately the destructive kind of state: if it is stale
 * it rewrites a message the human did not mean. {@link ARM_TTL_MS} bounds that,
 * the next human prompt consumes it, and an explicit `redo:` request id always
 * wins over it.
 *
 * @module dsh-redo
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
// Type-only: pull the `fs/*-intent` and `tools/pre-execute` event declarations
// into the Cordis `Events` map. Neither package is imported at runtime.
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-tools'

import { listTurns, readTurnSnapshot, sweepRetention, TurnCapture } from './record.ts'
import { restoreSnapshot, type RestoreReport } from './restore.ts'
import type { StoreConfig } from './snapshot.ts'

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

/** Prefix the client writes into the prompt request id of a retry. */
const REDO_PREFIX = 'redo:'

/**
 * The target seq as the client mints it: digits, then the uuid fence.
 *
 * Digits only on purpose. `Number()` would accept `''` as 0, `'0x10'` as 16,
 * and `'1e3'` as 1000, so a malformed request id could name a seq the human
 * never asked for — and 0 is the protected session head, which turns a junk
 * id into a host error instead of a no-op.
 */
const REDO_REQUEST_ID = /^(\d+):(files:)?/

/** How long an armed composer rewrite waits for the next human prompt. */
const ARM_TTL_MS = 5 * 60 * 1000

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
const USAGE = '/redo <message seq>|off'

/** One pending rewind, recorded at pre-step and consumed at request. */
interface RedoPlan {
  readonly turn: number
  readonly step: number
  /** Session seq of the user message the human asked to redo. */
  readonly target: number
  /** Restore the target Turn's files in the same step as the rewind. */
  readonly restore: boolean
}

/** One armed composer rewrite, waiting for the next human prompt. */
interface ArmedTarget {
  /** Session seq the next prompt should rewrite. */
  readonly target: number
  /** Unix epoch ms of the arming click, bounded by {@link ARM_TTL_MS}. */
  readonly at: number
  /** Restore the target Turn's files when the armed send lands. */
  readonly restore: boolean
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

/**
 * Whether one claimed message is a human prompt the composer sent.
 * @param source - the claimed message's producer source.
 * @returns true for a user prompt, which carries a client-minted request id.
 */
function isHumanPrompt(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  const record = source as { kind?: unknown; rpcId?: unknown }
  return record.kind === 'user' && typeof record.rpcId === 'string'
}

/**
 * Read the redo target out of a message source.
 *
 * The optional `files` word rides the same request id, so a retry can ask for
 * the file restore without a second round-trip to the Host.
 *
 * @param source - the claimed message's producer source.
 * @returns the target seq and whether files should be restored, or undefined
 *   for an ordinary prompt.
 */
function redoTarget(source: unknown): { readonly target: number; readonly restore: boolean } | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const record = source as { kind?: unknown; rpcId?: unknown }
  if (record.kind !== 'user' || typeof record.rpcId !== 'string') return undefined
  if (!record.rpcId.startsWith(REDO_PREFIX)) return undefined
  const match = REDO_REQUEST_ID.exec(record.rpcId.slice(REDO_PREFIX.length))
  if (match === null) return undefined
  const parsed = Number(match[1])
  if (!Number.isSafeInteger(parsed)) return undefined
  return { target: parsed, restore: match[2] === 'files:' }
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
 * range ends at the surface tail as it stands now: the new message, written
 * afterwards, survives and becomes the head of the context.
 *
 * @param agent - agent whose session surface is rewritten.
 * @param target - seq of the user message to drop, together with the tail.
 * @param turn - open turn that owns this append.
 * @param step - open step that owns this append.
 * @throws when the target is no longer part of the active context, or is not a
 *   human user message.
 */
function rewind(agent: Agent, target: number, turn: number, step: number): void {
  const why = refusalOf(agent, target)
  if (why !== undefined) throw new Error(`redo: message ${target} ${REFUSAL_THROWN[why]}`)
  const nodes = [...agent.session.surface.nodes]
  const shadowed = nodes.slice(nodes.indexOf(target as SessionSeq))
  agent.session.append('system/message', {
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
  })
}

/** What one `/redo` argument asked for. */
type RedoCommand =
  /** Arm the next send to rewrite `target`. */
  | { readonly kind: 'arm'; readonly target: number; readonly restore: boolean }
  /** Put `target`'s Turn's files back and leave the conversation alone. */
  | { readonly kind: 'files'; readonly target: number }
  /** Disarm. */
  | { readonly kind: 'off' }

/**
 * Parse the `/redo` argument.
 *
 * The client calls this command; the human never types it. The extra words are
 * part of that call, not a user-facing grammar:
 *
 * - `files` restores the files **and** arms the rewind, so the send that follows
 *   takes both the conversation and the workspace back;
 * - `restore` restores the files **now** and leaves the conversation untouched —
 *   the "the code broke but the discussion was useful" case that Cline calls
 *   Restore Files and Claude Code calls Restore code.
 *
 * @param rawInput - command text after the verb, verbatim.
 * @returns the requested action, or undefined when malformed.
 */
function parseRedoCommand(rawInput: string): RedoCommand | undefined {
  const trimmed = rawInput.trim()
  if (trimmed === 'off') return { kind: 'off' }
  const match = /^(\d+)(?:\s+(files|restore))?$/u.exec(trimmed)
  if (match === null) return undefined
  const target = Number(match[1])
  if (!Number.isSafeInteger(target)) return undefined
  if (match[2] === 'restore') return { kind: 'files', target }
  return { kind: 'arm', target, restore: match[2] === 'files' }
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
 * Install the redo hooks, the arming command, and the snapshot recorder.
 * @param ctx - host context carrying the agent registry, the command registry,
 *   and the filesystem whose write intents drive snapshots.
 * @param config - user settings from the profile; absent means the defaults.
 */
export function apply(ctx: Context, config?: Config): void {
  const settings = resolveConfig(config)
  const plans = new WeakMap<Agent, RedoPlan>()
  const armed = new WeakMap<Agent, ArmedTarget>()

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

  // The client half calls this; the human never types it. Its one job that
  // cannot happen any other way is arming: the composer mints its own submission
  // request id, so the only way to turn the *next* send into a rewrite is for the
  // Host to remember the target until that send arrives. Nothing is written here
  // — a Turn opened from this command would carry a number the loop's own
  // counter never sees, and the loop's next turn would reuse it.
  ctx.effect(() => ctx.commands.register({
    name: 'redo',
    description: 'Rewrite the conversation from an earlier message: the next message you send replaces it',
    input: { hint: '<message seq>|off' },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const parsed = parseRedoCommand(invocation.rawInput)
      if (parsed === undefined) return { kind: 'error', text: `redo: usage ${USAGE}` }
      if (parsed.kind === 'off') {
        armed.delete(invocation.agent)
        return { kind: 'success' }
      }
      // Restore-only: put this Turn's files back and leave the conversation as
      // it is. Nothing is armed, because the user asked to keep the discussion —
      // Cline's "Restore Files", Claude Code's "Restore code".
      if (parsed.kind === 'files') {
        const turn = turnOf(invocation.agent, parsed.target)
        if (turn === undefined) return { kind: 'error', text: `redo: message ${parsed.target} is not in a turn` }
        const restored = await restoreTurn(invocation.agent, parsed.target)
        if (restored === undefined) {
          return { kind: 'error', text: `redo: turn ${turn} changed no files this plugin recorded` }
        }
        return {
          kind: 'success',
          text: `redo: restored ${restored.restored.length}, removed ${restored.removed.length}`
            + `, skipped ${restored.skipped.length}`,
        }
      }
      const why = refusalOf(invocation.agent, parsed.target)
      if (why !== undefined) return { kind: 'error', text: `redo: ${REFUSAL_SHOWN[why]}` }
      armed.set(invocation.agent, { target: parsed.target, at: Date.now(), restore: parsed.restore })
      return { kind: 'success' }
    },
  }), 'dsh-redo: redo command')

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    // Every write from here on belongs to this Turn, so the fs intents can name
    // the snapshot it should land in.
    openTurns.set(agent, turn)
    const explicit = messages
      .map(message => redoTarget(message.source))
      .find(parsed => parsed !== undefined)
    if (explicit !== undefined) {
      // A retry names its own target, so it outranks anything waiting in the
      // composer — and the client that sent it expects exactly that interval.
      armed.delete(agent)
      plans.set(agent, { turn, step, target: explicit.target, restore: explicit.restore })
      return next()
    }
    const pending = armed.get(agent)
    if (pending !== undefined && messages.some(message => isHumanPrompt(message.source))) {
      // One arm, one prompt: consume it even when it has expired, so a stale
      // click cannot rewrite an unrelated message later in the session.
      armed.delete(agent)
      if (Date.now() - pending.at <= ARM_TTL_MS) {
        plans.set(agent, { turn, step, target: pending.target, restore: pending.restore })
      }
    }
    return next()
  })

  ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    const plan = plans.get(agent)
    if (plan !== undefined && plan.turn === turn && plan.step === step) {
      plans.delete(agent)
      // Restore before the rewrite commits: a failure must not leave the
      // conversation rewound and the files describing the old work.
      if (plan.restore) await restoreTurn(agent, plan.target)
      rewind(agent, plan.target, turn, step)
    }
    return next()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    plans.delete(agent)
    armed.delete(agent)
    captures.delete(agent)
  })

  // Close the Turn's capture when it ends: every tool that wrote has settled by
  // then, so the index describes the whole Turn and not a prefix of it.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    for (const [agent, capture] of captures) {
      if (agent.session !== session) continue
      if (!capture.matches(session.id, event.data.turn)) continue
      captures.delete(agent)
      void capture.close().catch((error: unknown) => {
        logger.warn(`redo: cannot store the snapshot of turn ${event.data.turn}: ${String(error)}`)
      })
    }
  })

  /**
   * Put the files a message's Turn changed back to their earlier state.
   *
   * Restoring is destructive, so it is deliberately the caller's decision (the
   * client asks first) and every path it could not restore is logged rather
   * than hidden.
   *
   * @param agent - agent owning the Session.
   * @param target - session seq of the message whose Turn is restored.
   * @returns the number of restored and removed paths.
   */
  const restoreTurn = async (agent: Agent, target: number): Promise<RestoreReport | undefined> => {
    if (snapshotStore === undefined) return undefined
    const turn = turnOf(agent, target)
    if (turn === undefined) return undefined
    const stored = await readTurnSnapshot(snapshotStore, agent.session.id, turn)
    if (stored === undefined) return undefined
    const report = await restoreSnapshot(stored, { config: snapshotStore, overwrite: true })
    if (report.skipped.length > 0) {
      logger.warn(`redo: turn ${turn} restored ${report.restored.length}, removed ${report.removed.length}, skipped ${report.skipped.length}`)
    }
    return report
  }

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
        await sweepRetention(snapshotStore, settings)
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
