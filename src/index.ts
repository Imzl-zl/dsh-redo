/**
 * dsh-redo — host composition root.
 *
 * Wires configuration (`config.ts`), single-writer store lock (`writer-lock.ts`),
 * C2 startup root injection (`boot.ts`), execution-phase tool/fs tracking
 * (`tool-tracker.ts`), snapshot persistence (`record.ts` / `restore.ts`), and
 * rewind command/loop hooks (`rewind.ts`).
 *
 * **This plugin never opens a turn.** Both retraction and Host-owned retry
 * append their `system/message` surface replacement inside a step the loop
 * already opened (`agent/request`), keeping Turn numbering strictly owned by
 * the loop.
 *
 * @module dsh-redo
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { FileSystem, FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { SessionSeq } from '@deepseek-ai/dsh-session'

import { bootInjection } from './boot.ts'
import {
  Config, DEFAULT_READ_ONLY_TOOLS, resolveConfig, type ResolvedConfig,
} from './config.ts'
import {
  mergeSnapshots,
  type AfterSide, type RangeIntegrity, type SnapshotSide, type StoredSnapshot,
} from './index-format.ts'
import { REDO_ARGUMENTS, RETRACT_HOOK, RETRY_NOT_ADMITTED, formatRestoreSummary, parseRedoCommand } from './protocol.ts'
import {
  CaptureLedger, markTurnUnobserved, readSnapshotRange, recordEmptyTurn, TurnCapture, whenAllRecorded, whenRecorded,
} from './record.ts'
import {
  applyRestorePlan, planRestore, type RestorePlan, type RestoreReport, type SkippedPath,
} from './restore.ts'
import {
  beginOperation, describeSkips, finishOperation, isInternalSentinel, isOnSurface,
  lastClosedTurn, REFUSAL_SHOWN, refusalOf, retryMessageFor, rewind,
  sentinelMessage, settleOnOwnTurn, staleReason, strictRefusal, turnOf,
  type Operation, type RedoPlan,
} from './rewind.ts'
import { digestFile, type StoreConfig } from './snapshot.ts'
import { TurnExecutionTracker } from './tool-tracker.ts'
import { acquireWriterLock } from './writer-lock.ts'

/**
 * Local declaration for `webserver/index-inject` so this plugin stays free of
 * any runtime or package dependency on `@deepseek-ai/dsh-host-webserver`.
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
export const inject = ['agents', 'commands', 'fs']
export { Config, DEFAULT_READ_ONLY_TOOLS, resolveConfig, type ResolvedConfig }

/** Read one optional service, tolerating minimal test contexts without `get`. */
function serviceOf(ctx: Context, name: string): unknown {
  const lookup = (ctx as { get?: (service: string) => unknown }).get
  return typeof lookup === 'function' ? lookup.call(ctx, name) : undefined
}

/** Resolve the persistent snapshot store root under `$DSH_HOME/redo/snapshots`. */
function storeConfig(ctx: Context, settings: ResolvedConfig): StoreConfig | undefined {
  const home = serviceOf(ctx, 'dshHomePath') as ((...segments: string[]) => string) | undefined
  if (home === undefined) return undefined
  return { root: home('redo', 'snapshots'), maxBytes: settings.maxFileBytes }
}

/**
 * Install the `/redo` command, loop rewind hooks, C2 boot injection, and
 * execution-phase file snapshot recorder.
 * @param ctx - host context carrying `agents`, `commands`, and `fs`.
 * @param config - user settings from the profile; absent means defaults.
 */
export function apply(ctx: Context, config?: Config): void {
  const settings = resolveConfig(config)
  const plans = new WeakMap<Agent, RedoPlan>()
  const operations = new WeakMap<Agent, Operation>()
  const activeBySession = new Map<string, Operation>()
  const disposed = new WeakSet<Agent>()
  const captures = new Map<Agent, TurnCapture>()
  const tracker = new TurnExecutionTracker(settings.readOnlyTools)
  const logger = ctx.logger ?? console

  const snapshotStore = storeConfig(ctx, settings)
  const ledger = snapshotStore === undefined ? undefined : new CaptureLedger(snapshotStore)
  const writer = snapshotStore === undefined ? undefined : acquireWriterLock(snapshotStore)
  const writesSnapshots = writer?.kind === 'owner'

  const noWriterText = (): string => {
    if (writer === undefined) return 'redo: file snapshots are unavailable on this host'
    if (writer.kind === 'owner') return 'redo: file snapshots are unavailable in this process'
    if (writer.kind === 'held') {
      return `redo: the snapshot store is owned by another Host process (${writer.detail}); file snapshots are read-only here`
    }
    return `redo: file snapshots cannot be made exclusive in this process (${writer.detail}); they are read-only here`
  }

  ctx.on('webserver/index-inject', (table, peer) => {
    const separator = process.platform === 'win32' ? '\\' : '/'
    table.push(bootInjection(snapshotStore?.root, peer, separator))
  })

  ctx.effect(() => () => {
    if (writer?.kind !== 'owner') return
    void whenAllRecorded().then(() => { writer.lock.release() }).catch((error: unknown) => {
      logger.warn(`redo: cannot release the snapshot store lock: ${String(error)}`)
    })
  }, 'dsh-redo: snapshot store writer lock')

  const captureFor = (agent: Agent, turn: number): TurnCapture => {
    const existing = captures.get(agent)
    if (existing !== undefined && existing.matches(agent.session.id, turn)) return existing
    const created = new TurnCapture(snapshotStore as StoreConfig, agent.session.id, turn, message => { logger.warn(message) })
    captures.set(agent, created)
    ledger?.track(created)
    return created
  }

  const fs = serviceOf(ctx, 'fs') as Pick<FileSystem, 'processPath' | 'stat'> | undefined
  if (snapshotStore !== undefined && fs !== undefined) {
    const downgradeTurn = async (sessionId: string, turn: number | undefined): Promise<void> => {
      if (turn === undefined) return
      await markTurnUnobserved(snapshotStore, sessionId, turn).catch((error: unknown) => {
        logger.warn(`redo: cannot mark turn ${String(turn)} unknown after a late write: ${String(error)}`)
      })
    }

    /**
     * Prove what one mutated target holds now, from the tool's own post-write
     * observation.
     *
     * `fs/observed` carries the provider's opaque version token for the file
     * the tool just wrote. Comparing it with `ctx.fs.stat(target)` (the same
     * provider the local tool wrote through) binds the bytes read back here to
     * that write: if anything changed the file in between, the version no
     * longer matches and the result is `unknown`, never a guess. The token is
     * only compared for equality — its shape is never interpreted.
     */
    const afterFor = async (
      _execution: unknown, target: FsTarget, observation: FsObservation | undefined, ok: boolean,
    ): Promise<AfterSide> => {
      if (!ok) return { kind: 'unknown', reason: 'failed' }
      if (observation === undefined) return { kind: 'unknown', reason: 'unverified' }
      if (observation.kind === 'absent') {
        const info = await fs.stat(target)
        return info === undefined ? { kind: 'absent' } : { kind: 'unknown', reason: 'changed' }
      }
      const info = await fs.stat(target)
      if (info === undefined || info.version !== observation.version) return { kind: 'unknown', reason: 'changed' }
      const hashed = await digestFile(fs.processPath(target), settings.maxFileBytes)
      if (!hashed.ok) return { kind: 'unknown', reason: hashed.reason === 'large' ? 'large' : 'changed' }
      const confirmed = await fs.stat(target)
      if (confirmed === undefined || confirmed.version !== observation.version) {
        return { kind: 'unknown', reason: 'changed' }
      }
      return {
        kind: 'file',
        digest: hashed.digest.digest,
        size: hashed.digest.size,
        binary: hashed.digest.binary,
      }
    }

    tracker.attach(ctx, {
      writesSnapshots,
      downgradeTurn,
      warn: message => { logger.warn(message) },
      afterFor,
      recordAfter: (agent, turn, target, after) => {
        const recorder = captures.get(agent)
        if (recorder === undefined || !recorder.matches(agent.session.id, turn)) {
          // The index was already sealed and published; a result arriving now
          // is a write that escaped its Turn boundary, so downgrade the record
          // instead of certifying a state it does not describe.
          void downgradeTurn(agent.session.id, turn)
          return
        }
        recorder.recordAfter(fs.processPath(target), after)
      },
      captureForTurn: async (agent, turn, local, target) => {
        const recorder = captureFor(agent, turn)
        if (!local) {
          recorder.noteUnrestorable(target.displayPath, 'exec-host')
          return 'recorded'
        }
        let absolute: string
        try {
          absolute = fs.processPath(target)
        } catch (error: unknown) {
          logger.warn(`redo: cannot resolve a snapshot path for turn ${turn}: ${String(error)}`)
          return 'unresolved'
        }
        recorder.capture(absolute)
        await recorder.settled()
        return 'recorded'
      },
    })
  }

  const planRange = async (agent: Agent, target: number): Promise<
    | {
        readonly ok: true
        readonly plan: RestorePlan
        readonly origin: { readonly snapshot: StoredSnapshot; readonly integrity: RangeIntegrity }
      }
    | { readonly ok: false; readonly text: string }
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
      return {
        ok: false,
        text: `redo: turn ${String(turn)} has no file snapshots; files changed by terminal commands cannot be restored`,
      }
    }
    return {
      ok: true,
      plan: await planRestore(merged, snapshotStore, range.integrity),
      origin: { snapshot: merged, integrity: range.integrity },
    }
  }

  /** One restore report as the command result text and log detail. */
  const summarizeRestore = (agent: Agent, plan: RestorePlan, report: RestoreReport) => {
    const text = formatRestoreSummary({
      restored: report.restored.length,
      removed: report.removed.length,
      skipped: report.skipped.length,
    })
    const details: string[] = []
    if (report.already.length > 0) details.push(`${report.already.length} already at the pre-turn content`)
    if (report.skipped.length > 0) details.push(describeSkips(report.skipped))
    if (report.stopped === 'cancelled') details.push('stopped before every path was handled (cancelled)')
    if (report.integrity.kind !== 'complete') details.push(`range incomplete: ${report.integrity.detail}`)
    if (details.length === 0) return { report, text }
    logger.warn(`redo: turn ${String(plan.turn)} restore of ${agent.session.id}: ${details.join('; ')}`)
    return { report, text: `${text}; ${details.join('; ')}` }
  }

  const applyPlan = async (agent: Agent, plan: RestorePlan, signal: AbortSignal) => {
    const report = await applyRestorePlan(plan, {
      config: snapshotStore as StoreConfig,
      signal,
    })
    return summarizeRestore(agent, plan, report)
  }

  /** The after side for a captured pre-state that was left untouched. */
  const afterFromSide = (side: SnapshotSide): AfterSide => {
    if (side.kind === 'file') {
      return { kind: 'file', digest: side.digest, size: side.size, binary: side.binary }
    }
    if (side.kind === 'absent') return { kind: 'absent' }
    return { kind: 'unknown', reason: 'unverified' }
  }

  /**
   * Apply a strict restore inside the Turn the loop opened for it.
   *
   * Each write is captured like any other mutation of that Turn: its pre-state
   * becomes the entry's `side`, and the restored state is recorded as `after`.
   * The Turn's index therefore carries the whole truth of what the rewind did,
   * so a later, wider rewind can merge through it instead of refusing the span
   * as an uncaptured plugin write. Paths whose write was skipped or cancelled
   * keep the captured state as their after side, because nothing changed them.
   */
  const applyStrictInTurn = async (agent: Agent, turn: number, plan: RestorePlan, signal: AbortSignal) => {
    const recorder = captureFor(agent, turn)
    const restored: string[] = []
    const removed: string[] = []
    const already: string[] = [...plan.already]
    const skipped: SkippedPath[] = [...plan.skipped]
    let stopped: 'cancelled' | undefined
    for (const entry of plan.ready) {
      if (signal.aborted) {
        stopped = 'cancelled'
        break
      }
      recorder.capture(entry.path)
      await recorder.settled()
      // Applying one entry at a time keeps the capture immediately before that
      // entry's write: a batch capture would read a path after an earlier entry
      // in the same plan had already been rewritten.
      const single = await applyRestorePlan({
        turn: plan.turn,
        ready: [entry],
        already: [],
        skipped: [],
        integrity: plan.integrity,
      }, { config: snapshotStore as StoreConfig, signal })
      restored.push(...single.restored)
      removed.push(...single.removed)
      skipped.push(...single.skipped)
      if (single.skipped.some(item => item.reason === 'failed')) {
        // A failed write may have changed part of the file; the result is not a
        // state this Turn can prove.
        recorder.recordAfter(entry.path, { kind: 'unknown', reason: 'failed' })
      } else if (single.stopped === undefined && single.restored.includes(entry.path)) {
        recorder.recordAfter(entry.path, afterFromSide(entry.side))
      } else if (single.stopped === undefined && single.removed.includes(entry.path)) {
        recorder.recordAfter(entry.path, { kind: 'absent' })
      } else {
        // Nothing was written for this entry (skipped, cancelled, or already
        // at both sides): its captured pre-state is still what is on disk.
        const captured = recorder.capturedSide(entry.path)
        if (captured !== undefined) recorder.recordAfter(entry.path, afterFromSide(captured))
      }
      if (single.stopped !== undefined) {
        stopped = single.stopped
        break
      }
    }
    return summarizeRestore(agent, plan, {
      turn: plan.turn,
      restored,
      removed,
      already,
      skipped,
      integrity: plan.integrity,
      ...stopped === undefined ? {} : { stopped },
    })
  }

  const releaseOperation = (agent: Agent, operation: Operation): void => {
    if (operations.get(agent) === operation) operations.delete(agent)
  }

  const dropOwnSentinel = (agent: Agent, operation: Operation): void => {
    if (operation.mode === 'restore' || disposed.has(agent)) return
    agent.inbox.remove(operation.id as never)
  }

  const runRewind = async (agent: Agent, operation: Operation, restore: boolean): Promise<CommandResult> => {
    const retry = operation.mode === 'retry'
    const action = retry ? 'retry' : 'retraction'
    if (restore) {
      const planned = await planRange(agent, operation.target)
      if (!planned.ok) return { kind: 'error', text: planned.text }
      const refusal = strictRefusal(planned.plan)
      if (refusal !== undefined) return { kind: 'error', text: refusal }
      operation.plan = planned.plan
      operation.origin = planned.origin
    }
    const message = retry ? retryMessageFor(agent, operation.target, operation.id) : sentinelMessage(operation.id)
    if (message === undefined) {
      return { kind: 'error', text: `redo: message ${String(operation.target)} has no content to send again` }
    }
    const stale = staleReason(agent, operation, operations, disposed)
    if (stale !== undefined) return { kind: 'error', text: stale }
    operation.stage = 'queued'
    try {
      agent.followup(message)
    } catch (error: unknown) {
      operation.stage = 'done'
      return {
        kind: 'error',
        text: `redo: cannot start the ${action}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    await settleOnOwnTurn(agent, operation)
    operation.stage = 'done'
    const outcome = operation.outcome
    if (retry && outcome?.kind === 'success' && !isOnSurface(agent, operation.id)) {
      return { kind: 'error', text: RETRY_NOT_ADMITTED }
    }
    return outcome ?? {
      kind: 'error',
      text: `redo: the ${action} turn ended before the replacement could be written; nothing was retracted`,
    }
  }

  const runRestoreOnly = async (agent: Agent, operation: Operation): Promise<CommandResult> => {
    let running: Promise<CommandResult>
    try {
      running = agent.runMaintenance(async (signal): Promise<CommandResult> => {
        const planned = await planRange(agent, operation.target)
        if (!planned.ok) return { kind: 'error', text: planned.text }
        const restored = await applyPlan(agent, planned.plan, AbortSignal.any([signal, operation.commandSignal]))
        return { kind: 'success', text: restored.text }
      })
    } catch {
      return {
        kind: 'error',
        text: 'redo: the session just started work; restore the files once it is idle',
      }
    }
    try {
      return await running
    } catch (error: unknown) {
      return {
        kind: 'error',
        text: `redo: the file restore stopped: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  ctx.effect(() => ctx.commands.register({
    name: 'redo',
    description: 'Retract this message and everything after it, permanently',
    input: { hint: REDO_ARGUMENTS },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const parsed = parseRedoCommand(invocation.rawInput)
      if (parsed === undefined) return { kind: 'error', text: `redo: usage /redo ${REDO_ARGUMENTS}` }
      const agent = invocation.agent
      if (operations.has(agent)) {
        return { kind: 'error', text: 'redo: another redo operation is already running in this session; try again in a moment' }
      }
      const why = refusalOf(agent, parsed.target)
      if (why !== undefined) return { kind: 'error', text: `redo: ${REFUSAL_SHOWN[why]}` }
      if (agent.status !== 'idle') {
        return { kind: 'error', text: 'redo: the session is still answering; try again once the turn has ended' }
      }
      if (parsed.kind !== 'files') {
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
      const operation = beginOperation(mode, parsed.target, invocation.signal)
      operations.set(agent, operation)
      activeBySession.set(agent.session.id, operation)
      try {
        if (parsed.kind === 'files') return await runRestoreOnly(agent, operation)
        return await runRewind(agent, operation, parsed.restore)
      } finally {
        releaseOperation(agent, operation)
        if (activeBySession.get(agent.session.id) === operation) activeBySession.delete(agent.session.id)
        dropOwnSentinel(agent, operation)
      }
    },
  }), 'dsh-redo: redo command')

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    tracker.markObserved(agent.session.id, turn)
    const operation = operations.get(agent)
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
        plans.set(agent, { turn, step, operation: awaiting })
        if (awaiting.mode === 'retry') return next()
        return { kind: 'enter', messages: [claimed] }
      }
      finishOperation(awaiting, {
        kind: 'error',
        text: awaiting.mode === 'retry'
          ? 'redo: another turn started before the retry could run; nothing was retracted'
          : 'redo: another turn started before the retraction could run; nothing was retracted',
      })
    }
    const kept = messages.filter(message => !isInternalSentinel(message))
    if (kept.length !== messages.length) {
      if (kept.length === 0) return { kind: 'enter', messages: [] }
      messages.splice(0, messages.length, ...kept)
      return next()
    }
    return next()
  }, { prepend: true })

  ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
    const plan = plans.get(agent)
    if (plan === undefined || plan.turn !== turn || plan.step !== step) return next()
    plans.delete(agent)
    const { operation } = plan
    const retry = operation.mode === 'retry'
    const cancellation = AbortSignal.any([signal, operation.commandSignal])
    const cancel = (): void => {
      if (!signal.aborted) agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
    }
    const denied = (): string | undefined => {
      if (cancellation.aborted) return 'redo: the operation was cancelled; nothing was retracted'
      if (operations.get(agent) !== operation || disposed.has(agent)) {
        return `redo: the ${retry ? 'retry' : 'retraction'} lost ownership of the session before it could write; nothing was retracted`
      }
      const why = refusalOf(agent, operation.target)
      return why === undefined ? undefined : `redo: ${REFUSAL_SHOWN[why]}`
    }

    const resolved = await next().then(
      config => ({ ok: true as const, config }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    if (retry && !resolved.ok) {
      finishOperation(operation, {
        kind: 'error',
        text: `redo: the request could not be prepared (${resolved.error instanceof Error ? resolved.error.message : String(resolved.error)}); nothing was retracted`,
      })
      throw resolved.error
    }
    const resume = () => {
      if (!resolved.ok) throw resolved.error
      return resolved.config
    }
    let summary = ''
    const refuse = (reason: string) => {
      finishOperation(operation, { kind: 'error', text: summary ? `${summary}; ${reason}` : reason })
      cancel()
      return resume()
    }
    const beforeDisk = denied()
    if (beforeDisk !== undefined) return refuse(beforeDisk)
    if (operation.plan !== undefined) {
      // Re-classify the same span against the disk immediately before writing.
      // Between the pre-flight and this hook a file can change (the user edits
      // it, another process writes it, another client retries); the old plan
      // would then restore some paths and skip others, refusing the
      // replacement after a partial write. A fresh classification turns that
      // into a refusal with zero writes.
      if (operation.origin !== undefined) {
        const fresh = await planRestore(
          operation.origin.snapshot,
          snapshotStore as StoreConfig,
          operation.origin.integrity,
        )
        const refusal = strictRefusal(fresh)
        if (refusal !== undefined) {
          finishOperation(operation, { kind: 'error', text: refusal })
          cancel()
          return resume()
        }
        operation.plan = fresh
      }
      const beforeApply = denied()
      if (beforeApply !== undefined) return refuse(beforeApply)
      const restored = await applyStrictInTurn(agent, turn, operation.plan, cancellation).catch((error: unknown) => {
        finishOperation(operation, {
          kind: 'error',
          text: `redo: the file restore stopped: ${error instanceof Error ? error.message : String(error)}`,
        })
        cancel()
        throw error
      })
      summary = restored.text
      if (restored.report.skipped.length > 0 || restored.report.stopped !== undefined) {
        return refuse('the conversation was left unchanged')
      }
      const beforeWrite = denied()
      if (beforeWrite !== undefined) return refuse(beforeWrite)
    }
    let seq: SessionSeq
    try {
      seq = rewind(agent, operation.target, turn, step)
    } catch (error: unknown) {
      return refuse(`redo: ${error instanceof Error ? error.message : String(error)}`)
    }
    const action = retry ? 'regenerating' : 'retracted'
    const notice = `${action} from ${String(operation.target)}`
    finishOperation(operation, {
      kind: 'success',
      sourceEventSeq: seq,
      text: summary === '' ? `redo: ${notice}` : retry ? `${summary}; ${notice}` : summary,
    })
    if (!retry) cancel()
    return resume()
  }, { prepend: true })

  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent)
    plans.delete(agent)
    const capture = captures.get(agent)
    if (capture !== undefined) {
      captures.delete(agent)
      ledger?.forget(capture)
    }
    const operation = operations.get(agent)
    if (operation === undefined) return
    finishOperation(operation, { kind: 'error', text: 'redo: the session closed before the retraction ran; nothing was retracted' })
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      tracker.onTurnStart(session.id, event.data.turn)
      return
    }
    if (event.type !== 'turn/end') return
    const turn = event.data.turn
    const coverage = tracker.onTurnEnd(session.id, turn)
    const active = activeBySession.get(session.id)
    const ours = active !== undefined
      && (active.turn === turn || (active.turn === undefined && active.stage === 'queued'))
    if (active !== undefined && ours) {
      active.close()
      if (activeBySession.get(session.id) === active) activeBySession.delete(session.id)
    }
    let capture: TurnCapture | undefined
    for (const [candidate, recorder] of captures) {
      if (candidate.session !== session) continue
      if (!recorder.matches(session.id, turn)) continue
      capture = recorder
      captures.delete(candidate)
      break
    }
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
    void recorded.then(async () => {
      await owned.sweep(settings)
    }).catch((error: unknown) => {
      logger.warn(`redo: retention sweep failed: ${String(error)}`)
    })
  })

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
