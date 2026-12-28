/**
 * Per-Session Turn execution tracking and `TurnCoverage` assembly.
 *
 * Single source of truth for:
 * - which Turn is open or was last closed per Session;
 * - which Turns this plugin observed from their first step;
 * - which Turns this plugin wrote through its own file restore;
 * - binding every dispatched tool execution (`tools/execute`, `{ prepend: true }`)
 *   to the Turn that started it, observing its `ctx.fs` activity, and settling
 *   the post-mutation state it left behind.
 *
 * Binding happens on `tools/execute` rather than `tools/pre-execute`: a call
 * denied by approval/guards or cancelled before dispatch never reaches
 * `tools/execute` and cannot pollute `opaqueTools`, while `{ prepend: true }`
 * guarantees the binding runs ahead of around-dispatch wrappers even when an
 * earlier `tools/pre-execute` policy short-circuits to `{ kind: 'allow' }`.
 *
 * The post-state is bound to the **same** execution object the tool body
 * receives: upstream's file tools emit `fs/observed(target, observation, exec)`
 * right after a successful mutation, and the pipeline hands the tool body the
 * very object this module saw in `tools/execute`. An observation for a target
 * this execution resolved a mutation intent for is therefore the provider's
 * version of what the tool just wrote; observations from reads, or from any
 * target this execution never asked to mutate, are ignored.
 *
 * @module dsh-redo/tool-tracker
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Type-only: pull the `fs/*` and `tools/execute` event declarations into Cordis `Events`.
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-tools'

import type { AfterSide, TurnCoverage } from './index-format.ts'

const INTENT_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/**
 * One tool execution as this plugin saw it.
 *
 * `turn` is bound at `tools/execute` and never re-read: the Turn that started a
 * tool owns its writes, even when the tool finishes after that Turn closed.
 * Only a known file tool can become covered by a recorded intent.
 */
export interface ExecutionRecord {
  readonly agent: Agent
  /** Whether the call runs on this process's `fs`; `false` means another execution host. */
  readonly local: boolean
  /** Turn that was open when the call started, or undefined outside any Turn. */
  readonly turn: number | undefined
  /** Tool name, for the coverage report. */
  readonly name: string
  coverage: 'awaiting-intent' | 'covered' | 'opaque'
  /** Targets this execution resolved a mutation intent for, keyed by target key. */
  readonly mutated: Map<string, FsTarget>
  /** Post-mutation observations the tool body emitted for those targets. */
  readonly observed: Map<string, FsObservation>
}

/** Callbacks the Host supplies when attaching `tools/execute` and `fs/*` hooks. */
export interface TrackerHooks {
  /** Whether this Host process owns the snapshot store writer lock. */
  readonly writesSnapshots: boolean
  /** Capture a local pre-state or record an exec-host refusal for an open Turn. */
  readonly captureForTurn: (agent: Agent, turn: number, local: boolean, target: FsTarget) => Promise<'recorded' | 'unresolved'>
  /** Downgrade a closed Turn's index when a write escaped its Turn boundary. */
  readonly downgradeTurn: (sessionId: string, turn: number | undefined) => Promise<void>
  /** Report one diagnostic the tracker cannot surface itself. */
  readonly warn: (message: string) => void
  /**
   * Prove what one mutated target holds after its tool body returned.
   * @param execution - the execution that mutated it.
   * @param target - the target it resolved an intent for.
   * @param observation - the post-write observation attributable to it, if any.
   * @param ok - whether the tool result was a success.
   * @returns the proven post-state, or why it is unknown.
   */
  readonly afterFor: (
    execution: ExecutionRecord, target: FsTarget, observation: FsObservation | undefined, ok: boolean,
  ) => Promise<AfterSide>
  /** Record the settled post-state on the Turn's capture. */
  readonly recordAfter: (agent: Agent, turn: number, target: FsTarget, after: AfterSide) => void
}

/**
 * Tracks Turn boundaries, tool dispatches, and `ctx.fs` observations across Sessions.
 */
export class TurnExecutionTracker {
  private readonly readOnlyTools: ReadonlySet<string>
  private readonly observedTurns = new Map<string, Set<number>>()
  private readonly openTurnBySession = new Map<string, number>()
  private readonly closedTurnBySession = new Map<string, number>()
  private readonly executionsByTurn = new Map<string, Map<number, Set<ExecutionRecord>>>()
  private readonly owners = new WeakMap<object, ExecutionRecord>()

  constructor(readOnlyTools: readonly string[]) {
    this.readOnlyTools = new Set(readOnlyTools)
  }

  /** Record that this plugin watched `turn` from its first step (`agent/pre-step`). */
  markObserved(sessionId: string, turn: number): void {
    const observed = this.observedTurns.get(sessionId) ?? new Set<number>()
    observed.add(turn)
    this.observedTurns.set(sessionId, observed)
  }

  /** Record a `turn/start` boundary from the Session event stream. */
  onTurnStart(sessionId: string, turn: number): void {
    this.openTurnBySession.set(sessionId, turn)
  }

  /**
   * Close `turn` on `turn/end` and assemble its immutable {@link TurnCoverage}.
   * @param sessionId - owning Session.
   * @param turn - closing Turn number.
   * @returns coverage facts for that Turn's persisted index.
   */
  onTurnEnd(sessionId: string, turn: number): TurnCoverage {
    this.openTurnBySession.delete(sessionId)
    this.closedTurnBySession.set(sessionId, turn)
    const observed = this.observedTurns.get(sessionId)?.delete(turn) ?? false
    const runs = this.executionsByTurn.get(sessionId)
    const executions = runs?.get(turn)
    runs?.delete(turn)
    if (runs !== undefined && runs.size === 0) this.executionsByTurn.delete(sessionId)

    const opaqueTools: string[] = []
    for (const execution of executions ?? []) {
      if (execution.coverage === 'covered') continue
      if (!opaqueTools.includes(execution.name)) opaqueTools.push(execution.name)
    }
    return {
      observedFromStart: observed,
      opaqueTools,
      // The plugin's own restore writes are captured as ordinary mutations of
      // the Turn that ran them, so no new record has a self-restore gap. The
      // field stays in the format because an index written before that change
      // still says `true` and must keep refusing.
      selfRestored: false,
      lateWrites: false,
    }
  }

  /**
   * Register `tools/execute` and `fs/*-intent` listeners on `ctx`.
   *
   * Both `tools/execute` and `fs/*-intent` use `{ prepend: true }` and delegate
   * via `next()`: `fs-observation-policy` occupies the single intent decision
   * slot without calling `next()`, and `tools/execute` must bind `exec` before
   * around-dispatch wrappers run.
   */
  attach(ctx: Context, hooks: TrackerHooks): void {
    const handleIntent = async (target: FsTarget, actor: object | undefined): Promise<void> => {
      if (!hooks.writesSnapshots) return
      const owner = actor === undefined ? undefined : this.owners.get(actor)
      if (owner === undefined) return
      const sessionId = owner.agent.session.id
      const turn = owner.turn
      if (turn === undefined) {
        void hooks.downgradeTurn(sessionId, this.closedTurnBySession.get(sessionId))
        return
      }
      if (this.openTurnBySession.get(sessionId) !== turn) {
        void hooks.downgradeTurn(sessionId, turn)
        return
      }
      const outcome = await hooks.captureForTurn(owner.agent, turn, owner.local, target)
      if (outcome === 'unresolved') owner.coverage = 'opaque'
      else {
        if (owner.coverage === 'awaiting-intent') owner.coverage = 'covered'
        // A non-local mutation is recorded as unrestorable; there is no local
        // file whose post-state this process could prove.
        if (owner.local) owner.mutated.set(target.targetKey, target)
      }
    }

    const recordIntent = async <Decision>(
      target: FsTarget, actor: object | undefined, next: () => Decision | Promise<Decision>,
    ): Promise<Decision> => {
      const intent = await next()
      await handleIntent(target, actor)
      return intent
    }
    ctx.on('fs/write-intent', recordIntent, { prepend: true })
    ctx.on('fs/edit-intent', recordIntent, { prepend: true })
    ctx.on('fs/delete-intent', recordIntent, { prepend: true })

    ctx.on('fs/observed', (target, observation, actor) => {
      if (actor === undefined) return
      const owner = this.owners.get(actor)
      // A read observation for a path this execution never resolved a mutation
      // intent for says nothing about what it wrote.
      if (owner === undefined || !owner.mutated.has(target.targetKey)) return
      owner.observed.set(target.targetKey, observation)
    })

    ctx.on('tools/execute', async (exec, next) => {
      const agent = exec.agent
      let record: ExecutionRecord | undefined
      if (agent !== undefined) {
        const sessionId = agent.session.id
        const turn = this.openTurnBySession.get(sessionId)
        const host = exec.host
        const name = typeof exec.name === 'string' && exec.name !== '' ? exec.name : 'tool'
        record = {
          agent,
          local: host === undefined,
          turn,
          name,
          coverage: this.readOnlyTools.has(name) ? 'covered'
            : INTENT_TOOLS.has(name) ? 'awaiting-intent' : 'opaque',
          mutated: new Map(),
          observed: new Map(),
        }
        this.owners.set(exec, record)
        if (turn !== undefined) {
          const turns = this.executionsByTurn.get(sessionId) ?? new Map<number, Set<ExecutionRecord>>()
          const runs = turns.get(turn) ?? new Set<ExecutionRecord>()
          runs.add(record)
          turns.set(turn, runs)
          this.executionsByTurn.set(sessionId, turns)
        }
      }
      const result = await next()
      if (record !== undefined) await this.settle(record, result, hooks)
      return result
    }, { prepend: true })
  }

  /**
   * Settle the post-state of every target one execution mutated.
   *
   * Runs after the tool body returned, before the dispatch result is handed
   * back to the loop, so no later step can interleave a write of its own before
   * the read-back. A failure to prove the state is recorded as `unknown` — it
   * must never fail the tool result the model already produced, and it must
   * never be mistaken for a proven result.
   *
   * @param record - the finished execution.
   * @param result - what `next()` returned from the rest of the dispatch chain.
   * @param hooks - the Host's file-access callbacks.
   */
  private async settle(record: ExecutionRecord, result: unknown, hooks: TrackerHooks): Promise<void> {
    if (!hooks.writesSnapshots) return
    const turn = record.turn
    if (turn === undefined || record.mutated.size === 0) return
    const ok = typeof result === 'object' && result !== null
      && (result as { readonly isError?: unknown }).isError === false
    for (const target of record.mutated.values()) {
      let after: AfterSide
      try {
        after = await hooks.afterFor(record, target, record.observed.get(target.targetKey), ok)
      } catch (error: unknown) {
        hooks.warn(`redo: cannot prove the post-write state of ${target.displayPath}: ${String(error)}`)
        after = { kind: 'unknown', reason: 'unverified' }
      }
      try {
        hooks.recordAfter(record.agent, turn, target, after)
      } catch (error: unknown) {
        // A bookkeeping failure must not turn a successful tool call into an
        // error result the model would retry; the missing after is already the
        // conservative outcome (the restore refuses that path).
        hooks.warn(`redo: cannot record the post-write state of ${target.displayPath}: ${String(error)}`)
      }
    }
  }
}
