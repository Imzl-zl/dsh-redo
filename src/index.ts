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
import type { SessionSeq } from '@deepseek-ai/dsh-session'

import { bootInjection } from './boot.ts'
import {
  Config, DEFAULT_READ_ONLY_TOOLS, resolveConfig, type ResolvedConfig,
} from './config.ts'
import { RETRACT_HOOK, RETRY_NOT_ADMITTED, formatRestoreSummary } from './protocol.ts'
import {
  CaptureLedger, markTurnUnobserved, readSnapshotRange, recordEmptyTurn, TurnCapture, whenAllRecorded, whenRecorded,
} from './record.ts'
import {
  applyRestorePlan, mergeSnapshots, planRestore, type RestorePlan,
} from './restore.ts'
import {
  beginOperation, describeSkips, finishOperation, isInternalSentinel, isOnSurface,
  lastClosedTurn, parseRedoCommand, REFUSAL_SHOWN, refusalOf, retryMessageFor, rewind,
  sentinelMessage, settleOnOwnTurn, staleReason, strictRefusal, turnOf, USAGE,
  type Operation, type RedoPlan, type RestoreRun,
} from './rewind.ts'
import type { StoreConfig } from './snapshot.ts'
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

  const fs = serviceOf(ctx, 'fs') as { processPath(target: unknown): string } | undefined
  if (snapshotStore !== undefined && fs !== undefined) {
    const downgradeTurn = async (sessionId: string, turn: number | undefined): Promise<void> => {
      if (turn === undefined) return
      await markTurnUnobserved(snapshotStore, sessionId, turn).catch((error: unknown) => {
        logger.warn(`redo: cannot mark turn ${String(turn)} unknown after a late write: ${String(error)}`)
      })
    }

    tracker.attach(ctx, {
      writesSnapshots,
      downgradeTurn,
      captureForTurn: async (agent, turn, local, target) => {
        const recorder = captureFor(agent, turn)
        if (!local) {
          recorder.noteUnrestorable(target.displayPath, 'exec-host')
          return
        }
        let absolute: string
        try {
          absolute = fs.processPath(target as never)
        } catch {
          return
        }
        recorder.capture(absolute)
        await recorder.settled()
      },
    })
  }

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
    return { ok: true, plan: await planRestore(merged, snapshotStore, range.integrity) }
  }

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

  const releaseOperation = (agent: Agent, operation: Operation): void => {
    if (operations.get(agent) === operation) operations.delete(agent)
  }

  const dropOwnSentinel = (agent: Agent, operation: Operation): void => {
    if (operation.mode === 'restore' || disposed.has(agent)) return
    agent.inbox.remove(operation.id as never)
  }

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
    const stale = staleReason(agent, operation, operations, disposed)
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
      return { kind: 'error', text: RETRY_NOT_ADMITTED }
    }
    return outcome ?? {
      kind: 'error',
      text: 'redo: the retry turn ended before the replacement could be written; nothing was retracted',
    }
  }

  const runRetraction = async (agent: Agent, operation: Operation, restore: boolean): Promise<CommandResult> => {
    if (restore) {
      const planned = await planRange(agent, operation.target)
      if (!planned.ok) return { kind: 'error', text: planned.text }
      const refusal = strictRefusal(planned.plan)
      if (refusal !== undefined) return { kind: 'error', text: refusal }
      operation.plan = planned.plan
    }
    const stale = staleReason(agent, operation, operations, disposed)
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
    await settleOnOwnTurn(agent, operation)
    operation.stage = 'done'
    return operation.outcome ?? {
      kind: 'error',
      text: 'redo: the retraction turn ended before the replacement could be written; nothing was retracted',
    }
  }

  const runRestoreOnly = async (agent: Agent, operation: Operation): Promise<CommandResult> => {
    let running: Promise<RestoreRun>
    try {
      running = agent.runMaintenance(async (signal) => await restoreRange(agent, operation.target, signal))
    } catch {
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

  ctx.effect(() => ctx.commands.register({
    name: 'redo',
    description: 'Retract this message and everything after it, permanently',
    input: { hint: '<message seq> [files|restore]' },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      const parsed = parseRedoCommand(invocation.rawInput)
      if (parsed === undefined) return { kind: 'error', text: `redo: usage ${USAGE}` }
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
      const operation = beginOperation(mode, parsed.target)
      operations.set(agent, operation)
      activeBySession.set(agent.session.id, operation)
      try {
        if (parsed.kind === 'files') return await runRestoreOnly(agent, operation)
        if (parsed.kind === 'retry') return await runRetry(agent, operation, parsed.restore)
        return await runRetraction(agent, operation, parsed.restore)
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
        if (awaiting.mode === 'retry') {
          plans.set(agent, { kind: 'retry', turn, step, operation: awaiting })
          return next()
        }
        plans.set(agent, { kind: 'retract', turn, step, operation: awaiting })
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

  ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    const plan = plans.get(agent)
    if (plan === undefined || plan.turn !== turn || plan.step !== step) return next()
    plans.delete(agent)

    const applyPreflight = async (operation: Operation): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly text: string }> => {
      if (operation.plan === undefined) return { ok: true, text: '' }
      tracker.markSelfRestored(agent.session.id, turn)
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
      const why = report.stopped === 'cancelled'
        ? 'the restore was cancelled before every path was handled'
        : describeSkips(report.skipped)
      logger.warn(`redo: turn ${String(operation.plan.turn)} restore of ${agent.session.id}: ${why}`)
      return { ok: false, text: `${text}; ${why}` }
    }

    const denied = (operation: Operation): string | undefined => {
      if (operations.get(agent) !== operation || disposed.has(agent)) {
        return `redo: the ${operation.mode === 'retry' ? 'retry' : 'retraction'} lost ownership of the session before it could write; nothing was retracted`
      }
      const why = refusalOf(agent, operation.target)
      return why === undefined ? undefined : `redo: ${REFUSAL_SHOWN[why]}`
    }

    const cancel = (): void => {
      agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })
    }

    const resolved = await next().then(
      (cfg) => ({ ok: true as const, config: cfg }),
      (error: unknown) => ({ ok: false as const, error }),
    )

    if (plan.kind === 'retry') {
      const operation = plan.operation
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
        surrender(restored.text)
        if (!resolved.ok) throw resolved.error
        return resolved.config
      }
      if (!resolved.ok) {
        finishOperation(operation, {
          kind: 'error',
          text: `redo: the request could not be prepared (${resolved.error instanceof Error ? resolved.error.message : String(resolved.error)}); nothing was retracted`,
        })
        throw resolved.error
      }
      const late = denied(operation)
      if (late !== undefined) {
        surrender(late)
        return resolved.config
      }
      let seq: SessionSeq
      try {
        seq = rewind(agent, operation.target, turn, step)
      } catch (error: unknown) {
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
      return resolved.config
    }

    const operation = plan.operation
    const resume = () => {
      if (!resolved.ok) throw resolved.error
      return resolved.config
    }
    const abandon = (text: string): void => {
      finishOperation(operation, { kind: 'error', text })
      cancel()
    }
    const beforeDisk = denied(operation)
    if (beforeDisk !== undefined) {
      abandon(beforeDisk)
      return resume()
    }
    const restored = await applyPreflight(operation).catch((error: unknown) => {
      abandon(error instanceof Error ? error.message : String(error))
      throw error
    })
    if (!restored.ok) {
      abandon(restored.text)
      return resume()
    }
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
      text: restored.text === '' ? `redo: retracted from ${String(operation.target)}` : restored.text,
    })
    cancel()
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
