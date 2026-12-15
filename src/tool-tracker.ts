/**
 * Per-Session Turn execution tracking and `TurnCoverage` assembly.
 *
 * Single source of truth for:
 * - which Turn is open or was last closed per Session;
 * - which Turns this plugin observed from their first step;
 * - which Turns this plugin wrote through its own file restore;
 * - binding every dispatched tool execution (`tools/execute`, `{ prepend: true }`)
 *   to the Turn that started it and observing its `ctx.fs` activity.
 *
 * Binding happens on `tools/execute` rather than `tools/pre-execute`: a call
 * denied by approval/guards or cancelled before dispatch never reaches
 * `tools/execute` and cannot pollute `opaqueTools`, while `{ prepend: true }`
 * guarantees the binding runs ahead of around-dispatch wrappers even when an
 * earlier `tools/pre-execute` policy short-circuits to `{ kind: 'allow' }`.
 *
 * @module dsh-redo/tool-tracker
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Type-only: pull the `fs/*` and `tools/execute` event declarations into Cordis `Events`.
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-tools'

import type { TurnCoverage } from './index-format.ts'

/**
 * One tool execution as this plugin saw it.
 *
 * `turn` is bound at `tools/execute` and never re-read: the Turn that started a
 * tool owns its writes, even when the tool finishes after that Turn closed.
 * `visible` starts `true` only for explicitly configured `readOnlyTools`, and
 * flips `true` for any other tool the moment it touches `ctx.fs`.
 */
export interface ExecutionRecord {
  readonly agent: Agent
  /** Whether the call runs on this process's `fs`; `false` means another execution host. */
  readonly local: boolean
  /** Turn that was open when the call started, or undefined outside any Turn. */
  readonly turn: number | undefined
  /** Tool name, for the coverage report. */
  readonly name: string
  /** Whether the execution is proven not to hide uncaptured disk writes. */
  visible: boolean
}

/** Target shape passed to `fs/*-intent` waterfalls. */
export interface FsIntentTarget {
  readonly targetKey: string
  readonly displayPath: string
}

/** Callbacks the Host supplies when attaching `tools/execute` and `fs/*` hooks. */
export interface TrackerHooks {
  /** Whether this Host process owns the snapshot store writer lock. */
  readonly writesSnapshots: boolean
  /** Capture a local pre-state or record an exec-host refusal for an open Turn. */
  readonly captureForTurn: (agent: Agent, turn: number, local: boolean, target: FsIntentTarget) => Promise<void>
  /** Downgrade a closed Turn's index when a write escaped its Turn boundary. */
  readonly downgradeTurn: (sessionId: string, turn: number | undefined) => Promise<void>
}

/**
 * Tracks Turn boundaries, tool dispatches, and `ctx.fs` observations across Sessions.
 */
export class TurnExecutionTracker {
  private readonly readOnlyTools: ReadonlySet<string>
  private readonly observedTurns = new Map<string, Set<number>>()
  private readonly openTurnBySession = new Map<string, number>()
  private readonly closedTurnBySession = new Map<string, number>()
  private readonly selfWrittenTurns = new Map<string, Set<number>>()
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

  /** Record that this plugin wrote files directly through a restore during `turn`. */
  markSelfRestored(sessionId: string, turn: number): void {
    const written = this.selfWrittenTurns.get(sessionId) ?? new Set<number>()
    written.add(turn)
    this.selfWrittenTurns.set(sessionId, written)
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
    const selfRestored = this.selfWrittenTurns.get(sessionId)?.delete(turn) ?? false
    const runs = this.executionsByTurn.get(sessionId)
    const executions = runs?.get(turn)
    runs?.delete(turn)
    if (runs !== undefined && runs.size === 0) this.executionsByTurn.delete(sessionId)

    const opaqueTools: string[] = []
    for (const execution of executions ?? []) {
      if (execution.visible) continue
      if (!opaqueTools.includes(execution.name)) opaqueTools.push(execution.name)
    }
    return {
      observedFromStart: observed,
      opaqueTools,
      selfRestored,
      lateWrites: false,
    }
  }

  /** Note that one tool execution showed `ctx.fs` activity. */
  private markVisible(actor: object | undefined): void {
    if (actor === undefined) return
    const record = this.owners.get(actor)
    if (record !== undefined) record.visible = true
  }

  /**
   * Register `tools/execute`, `fs/*-intent`, and `fs/observed` listeners on `ctx`.
   *
   * Both `tools/execute` and `fs/*-intent` use `{ prepend: true }` and delegate
   * via `next()`: `fs-observation-policy` occupies the single intent decision
   * slot without calling `next()`, and `tools/execute` must bind `exec` before
   * around-dispatch wrappers run.
   */
  attach(ctx: Context, hooks: TrackerHooks): void {
    const handleIntent = async (target: FsIntentTarget, actor: object | undefined): Promise<void> => {
      if (!hooks.writesSnapshots) return
      const owner = actor === undefined ? undefined : this.owners.get(actor)
      if (owner === undefined) return
      owner.visible = true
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
      await hooks.captureForTurn(owner.agent, turn, owner.local, target)
    }

    ctx.on('fs/write-intent', async (target, actor, next) => {
      this.markVisible(actor)
      const intent = await next()
      await handleIntent(target, actor)
      return intent
    }, { prepend: true })

    ctx.on('fs/edit-intent', async (target, actor, next) => {
      this.markVisible(actor)
      const intent = await next()
      await handleIntent(target, actor)
      return intent
    }, { prepend: true })

    ctx.on('fs/delete-intent', async (target, actor, next) => {
      this.markVisible(actor)
      const intent = await next()
      await handleIntent(target, actor)
      return intent
    }, { prepend: true })

    ctx.on('fs/observed', (_target, _observation, actor) => {
      this.markVisible(actor)
    })

    // Note: tools/execute + readOnlyTools policy — see .agents/notes/implemented/2026-12-14-capability-slot-and-confirm-policy.md
    ctx.on('tools/execute', async (exec, next) => {
      const agent = exec.agent
      if (agent !== undefined) {
        const sessionId = agent.session.id
        const turn = this.openTurnBySession.get(sessionId)
        // `ToolExecution.host` arrived in 0.3.0-rc.1; on 0.2.2-rc.5 the field is
        // absent at both type and runtime, which is the same default-local case.
        const host = (exec as { readonly host?: unknown }).host
        const name = typeof exec.name === 'string' && exec.name !== '' ? exec.name : 'tool'
        const record: ExecutionRecord = {
          agent,
          local: host === undefined,
          turn,
          name,
          visible: this.readOnlyTools.has(name),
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
      return next()
    }, { prepend: true })
  }
}
