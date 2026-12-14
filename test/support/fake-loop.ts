/**
 * A miniature agent loop for the host tests.
 *
 * The host half no longer writes a turn of its own: a retraction asks the
 * **real** loop for a turn by queueing a sentinel message through
 * `agent.followup`, and depends on what the loop does with it — claim one
 * `next-turn` message, run `agent/pre-step` as a waterfall, open `step/start`,
 * run `agent/request`, and then honour the cancel by throwing on the aborted
 * signal before anything else is appended. A test that mocked the plugin would
 * assert nothing about that contract, so this stub reproduces the loop's side of
 * it (read from `agent-loop` at the running DSH version) and nothing else:
 *
 * - turn numbers advance privately, seeded from the stored log, and
 *   `turn/start` is appended before the claim;
 * - `agent/pre-step` is a waterfall; this stub adds no messages of its own, so
 *   the decision is entirely the tested listeners';
 * - `agent/request` is a waterfall, and the signal is checked on the next line,
 *   exactly where `prepareRequest` checks it;
 * - a claim is settled by `step/start`; a turn that fails before one opens
 *   returns its claim to the `next-turn` head (`Inbox.returnClaims`), unless the
 *   queue was cleared by a cancelling `cancel()`;
 * - an aborted turn closes as `step/end` + `turn/end(aborted, cause)` and the
 *   failure is contained at the driver boundary, so `whenIdle()` still resolves.
 *
 * Everything the loop does lands in the same event log the plugin reads, which
 * is what lets the cold-read test hand the result to the release V4 validator.
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'

/** One event, in the shape the release reader and this plugin both read. */
export interface StubEvent {
  seq: number
  type: string
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: readonly number[]
  time?: number
}

/** One replace operation on the surface. */
interface ReplaceOp {
  readonly op: 'replace'
  readonly startSeq: number
  readonly endSeq: number
}

/** A waterfall as cordis dispatches it: each listener decides whether to continue. */
export type Waterfall = <T>(
  event: string,
  payload: unknown,
  fallback: () => Promise<T>,
) => Promise<T>

/** A handler registered on the fake context. */
export type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

/** The dispatch surface a loop needs: the waterfall plus the session listeners. */
export interface Dispatcher {
  readonly waterfall: Waterfall
  readonly handlers: ReadonlyMap<string, readonly Handler[]>
}

/** One Session as the plugin reads it: a surface, a log, and appends. */
export class StubSession {
  readonly id: string
  readonly events: StubEvent[] = []
  private surfaceNodes: number[] = []

  constructor(id: string, stored: readonly StubEvent[] = []) {
    this.id = id
    for (const event of stored) {
      if (event.seq !== this.events.length) throw new Error('stored events must be contiguous from seq 0')
      this.events.push({ ...event })
      this.fold(event)
    }
  }

  /** The surface face this plugin reads. */
  get surface(): { readonly nodes: readonly number[] } {
    return { nodes: this.surfaceNodes }
  }

  append(
    type: string,
    data: unknown,
    options?: { surfaceOp?: unknown; sourceEventSeqs?: readonly number[] },
  ): StubEvent {
    const event: StubEvent = { seq: this.events.length, type, data, ...options }
    this.events.push(event)
    this.fold(event)
    return event
  }

  eventAt(seq: number): StubEvent | undefined {
    return this.events[seq]
  }

  snapshotEvents(): readonly StubEvent[] {
    return this.events
  }

  /** Apply one event's surface marker the way the release reader does. */
  private fold(event: StubEvent): void {
    if (event.surfaceOp === undefined) return
    if (event.surfaceOp === 'append') {
      this.surfaceNodes.push(event.seq)
      return
    }
    const op = event.surfaceOp as ReplaceOp
    const first = this.surfaceNodes.indexOf(op.startSeq)
    const last = this.surfaceNodes.indexOf(op.endSeq)
    if (first < 0 || last < first) {
      throw new Error(`surface replacement ${JSON.stringify(op)} is not on the current surface`)
    }
    this.surfaceNodes.splice(first, last - first + 1, event.seq)
  }
}

/** The agent face the plugin uses. */
export interface StubAgent {
  id: string
  session: StubSession
  status: 'idle' | 'running'
  inbox: {
    nextTurn: UserMessage[]
    nextStep: UserMessage[]
    /**
     * Remove one pending message, as `Inbox.remove` does.
     * @param messageId - identity of the pending message to remove.
     * @returns whether the message was still pending.
     */
    remove(messageId: string): boolean
  }
  model: { current(): Readonly<{ provider: string; model: string }> | undefined }
  followup(message: UserMessage): void
  send(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void
  steer(message: UserMessage): void
  inject(message: UserMessage): void
  cancel(cause: unknown, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  /**
   * Run one non-turn maintenance task from the true idle phase, as the shipped
   * `Agent.runMaintenance` does: it claims the agent synchronously, throws when a
   * turn or another task already owns it, and latches a wake submitted meanwhile
   * for replay at convergence.
   * @param task - the maintenance operation, with the signal a cancel aborts.
   */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** How the stub should behave. */
export interface LoopOptions {
  /** Turn number the stored log ended on; the next turn is this plus one. */
  readonly lastTurn?: number
  /** The host cannot resolve a model route, so `preStep` throws before any listener. */
  readonly noModel?: boolean
  /** Prompt assembly fails between `turn/start` and the claim. */
  readonly failBeforePreStep?: boolean
  /**
   * Do not drive the turn on `followup`; the test calls {@link StubLoop.runTurn}
   * itself, which is how a test can interleave a second message into the batch.
   */
  readonly manual?: boolean
  /**
   * `whenIdle()` never resolves.
   *
   * Models the regression a command waits for globally: a wait on "the agent is
   * idle" belongs to whatever the Session runs next, not to the turn the click
   * opened.
   */
  readonly stallWhenIdle?: boolean
}

/** The loop, and the inspection points a test needs. */
export interface StubLoop {
  readonly agent: StubAgent
  readonly session: StubSession
  /** Run one turn by hand (manual mode) and release `whenIdle`. */
  runTurn(): Promise<void>
  /**
   * Make a model route resolvable, or take it away.
   *
   * The failure this models is "the host cannot resolve a route": a retraction
   * that fails there leaves its sentinel returned to the queue, and the point of
   * the recovery test is what the *next* prompt does once a route is back.
   * @param available - whether `model.current()` answers a selection.
   */
  setModelAvailable(available: boolean): void
  /** Events this loop appended, in order. */
  readonly appended: readonly StubEvent[]
}

/** The model choice a healthy host resolves. */
const SELECTION = { provider: 'test-provider', model: 'test-model' } as const

/**
 * Build one loop over `session`, driven by the fake context's dispatch.
 * @param session - the session log this loop appends to.
 * @param dispatch - the context's waterfall and session listeners.
 * @param options - host behaviours to simulate.
 * @returns the agent, the session, and the manual driver.
 */
export function createLoop(session: StubSession, dispatch: Dispatcher, options: LoopOptions = {}): StubLoop {
  const inbox: StubAgent['inbox'] = {
    nextTurn: [],
    nextStep: [],
    remove(messageId) {
      for (const target of ['next-step', 'next-turn'] as const) {
        const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
        const index = queue.findIndex(message => message.id === messageId)
        if (index < 0) continue
        queue.splice(index, 1)
        // `ReactLoopInbox.remove()` splices with `discardRemoved`, so the removed
        // message records as canceled rather than becoming a new claim.
        recordSplice(target, index, 1, [], 'canceled')
        return true
      }
      return false
    },
  }
  const appended: StubEvent[] = []
  let phase: 'idle' | 'running' = 'idle'
  let lastTurn = options.lastTurn ?? 0
  let abort = new AbortController()
  let cause: unknown
  let activity: Promise<void> = Promise.resolve()
  let release: (() => void) | undefined
  /** Messages the loop took from the inbox and that no `step/start` or `turn/end` settled yet. */
  let pendingClaim: UserMessage[] = []
  /** Whether a cancelling `cancel()` discarded the queue, which suppresses {@link returnClaims}. */
  let claimDiscarded = false
  /** Whether the host can resolve a model route for the next step. */
  let modelAvailable = options.noModel !== true
  /** The in-flight maintenance task, if one owns the agent right now. */
  let maintenance: Promise<void> | undefined
  /** A wake that arrived while maintenance owned the agent, replayed afterwards. */
  let pendingWake = false

  const append = (
    type: string,
    data: unknown,
    opts?: { surfaceOp?: unknown; sourceEventSeqs?: readonly number[] },
  ): StubEvent => {
    const event = session.append(type, data, opts)
    appended.push(event)
    return event
  }

  const claim = (): UserMessage[] => {
    claimDiscarded = false
    const claimed = inbox.nextStep.splice(0, inbox.nextStep.length)
    if (claimed.length > 0) recordSplice('next-step', 0, claimed.length, [])
    const taken = inbox.nextTurn.splice(0, 1)
    if (taken.length > 0) recordSplice('next-turn', 0, taken.length, [])
    claimed.push(...taken)
    pendingClaim = claimed
    return claimed
  }

  /**
   * Return the batch claimed for an unopened step to the next-turn head.
   *
   * Mirrors `ReactLoopInbox.returnClaims()` (0.3.0-rc.1+): the driver calls it
   * before `turn/end` settles the claim, and it is a no-op once a `step/start`
   * or a clearing `cancel()` settled the batch. A stub that skipped this made
   * the sentinel disappear by accident, which is exactly the new-host behaviour
   * the plugin has to survive.
   */
  const returnClaims = (): void => {
    const returned = pendingClaim
    pendingClaim = []
    if (claimDiscarded || returned.length === 0) return
    const queued = new Set([...inbox.nextTurn, ...inbox.nextStep].map(message => message.id))
    const revived = returned.filter(message => !queued.has(message.id))
    if (revived.length === 0) return
    recordSplice('next-turn', 0, 0, revived)
    inbox.nextTurn.unshift(...revived)
  }

  /**
   * Record one durable inbox splice, the way `ReactLoopInbox` does.
   *
   * The sentinel's whole life is visible in the log through these events: it is
   * inserted into `next-turn` by `followup` and removed by the claim. They are
   * log-only (the release reader ignores them), but a test that rewinds the log
   * should see the same event stream a real session would.
   */
  const recordSplice = (
    target: 'next-turn' | 'next-step',
    start: number,
    removedCount: number,
    inserted: readonly UserMessage[],
    outcome?: 'canceled',
  ): void => {
    append('agent/inbox/spliced', {
      target,
      start,
      ...removedCount === 0 ? {} : { removedCount },
      inserted,
      ...outcome === undefined ? {} : { outcome },
    })
  }

  /** One turn, as the loop runs it: boundaries, claim, pre-step, step, request. */
  const runTurn = async (): Promise<void> => {
    lastTurn += 1
    const turn = lastTurn
    const signal = abort.signal
    append('turn/start', { turn })
    let reason: Record<string, unknown> | undefined
    try {
      const claimed = claim()
      if (!modelAvailable) throw new Error('agent has no provider/model')
      if (options.failBeforePreStep === true) throw new Error('system prompt assembly failed')
      const decision = await dispatch.waterfall('agent/pre-step', {
        agent, messages: claimed, turn, step: 1, signal, modelSelection: SELECTION,
      }, async () => ({ kind: 'enter', messages: claimed })) as { kind: string; messages?: UserMessage[] }
      if (decision.kind === 'reject') {
        reason = { kind: 'blocked' }
        return
      }
      const messages = decision.messages ?? []
      // A turn whose admitted batch is empty spends no step and no model call,
      // which is how the shipped loop handles a wake whose message was cleared.
      if (messages.length === 0) {
        reason = { kind: 'completed' }
        return
      }
      append('step/start', { turn, step: 1 })
      // A claim is settled by the step that admits it, not by the turn.
      pendingClaim = []
      try {
        await dispatch.waterfall('agent/request', { agent, turn, step: 1, signal }, async () => SELECTION)
        // This line is the retraction mechanism: the host checks the signal
        // right after `agent/request` returns, so a listener that cancelled has
        // had its append and nothing else can follow it.
        signal.throwIfAborted()
        for (const message of messages) {
          if ((message.source as { kind?: string }).kind === 'runtime-context') continue
          append('user/message', message, { surfaceOp: 'append' })
        }
        append('assistant/message', {
          turn,
          step: 1,
          message: { id: `answer-${String(turn)}`, role: 'assistant', source: { kind: 'assistant' }, content: [] },
        }, { surfaceOp: 'append' })
        reason = { kind: 'completed' }
      } finally {
        append('step/end', { turn, step: 1 })
      }
    } catch (error: unknown) {
      // Before `turn/end` settles the claim, the shipped loop returns it unless
      // the queue was cleared.
      returnClaims()
      if (signal.aborted) {
        reason = { kind: 'aborted', reason: cause }
        throw error
      }
      reason = {
        kind: 'error',
        error: { message: error instanceof Error ? error.message : String(error), code: 'UNKNOWN' },
      }
      throw error
    } finally {
      const closing = append('turn/end', { turn, reason: reason ?? { kind: 'error', error: { message: 'no reason', code: 'UNKNOWN' } } })
      // `turn/end` settles whatever a completed or blocked turn left claimed.
      pendingClaim = []
      // `session/event` is an emit-mode notification: the host hands over the
      // session and the event, with no continuation to await.
      for (const handler of dispatch.handlers.get('session/event') ?? []) {
        await (handler as unknown as (session: unknown, event: unknown) => Promise<void> | void)(session, closing)
      }
    }
  }

  const drive = async (): Promise<void> => {
    if (phase === 'running') return
    phase = 'running'
    agent.status = 'running'
    abort = new AbortController()
    cause = undefined
    try {
      await runTurn()
    } catch {
      // The real loop contains a failed or cancelled turn at the driver boundary.
    } finally {
      phase = 'idle'
      agent.status = 'idle'
      release?.()
      release = undefined
    }
  }

  const agent: StubAgent = {
    id: session.id,
    session,
    status: 'idle',
    inbox,
    model: { current: () => (modelAvailable ? SELECTION : undefined) },
    send(message, target, wakeup) {
      const boundary = target === 'next-turn' ? 'nextTurn' : 'nextStep'
      recordSplice(target, inbox[boundary].length, 0, [message])
      inbox[boundary].push(message)
      if (!wakeup || options.manual === true) return
      // Maintenance never sees a turn: waking input stays queued and is replayed
      // when the task releases the agent.
      if (maintenance !== undefined) {
        pendingWake = true
        return
      }
      // A live driver claims queued work itself; only an idle one starts work.
      if (phase === 'idle') activity = drive()
    },
    followup(message) {
      this.send(message, 'next-turn', true)
      if (options.manual !== true) return
      activity = new Promise<void>((resolve) => { release = resolve })
    },
    steer(message) { this.send(message, 'next-step', true) },
    inject(message) { this.send(message, 'next-step', false) },
    cancel(cancelCause, cancelOptions = {}) {
      cause = cancelCause
      if (cancelOptions.keepInbox !== true) {
        claimDiscarded = true
        // `ReactLoopInbox.clear()` empties next-step before next-turn, and each
        // splice settles as `canceled`.
        if (inbox.nextStep.length > 0) recordSplice('next-step', 0, inbox.nextStep.length, [], 'canceled')
        if (inbox.nextTurn.length > 0) recordSplice('next-turn', 0, inbox.nextTurn.length, [], 'canceled')
        inbox.nextTurn.length = 0
        inbox.nextStep.length = 0
      }
      if (phase !== 'idle') abort.abort(cancelCause)
    },
    whenIdle() { return options.stallWhenIdle === true ? new Promise<void>(() => {}) : activity },
    runMaintenance(task) {
      // The shipped loop claims the phase synchronously and refuses to stack.
      if (phase !== 'idle' || maintenance !== undefined) {
        throw new Error(`agent "${session.id}" already has active work`)
      }
      const signal = new AbortController().signal
      const run = (async () => {
        try {
          return await task(signal)
        } finally {
          maintenance = undefined
          activity = Promise.resolve()
          if (pendingWake) {
            pendingWake = false
            if (phase === 'idle') activity = drive()
          }
        }
      })()
      maintenance = run.then(() => {}, () => {})
      activity = maintenance
      return run
    },
  }

  return {
    agent,
    session,
    appended,
    setModelAvailable(available) { modelAvailable = available },
    async runTurn() {
      phase = 'running'
      agent.status = 'running'
      abort = new AbortController()
      cause = undefined
      try {
        await runTurn()
      } catch {
        // contained, as above
      } finally {
        phase = 'idle'
        agent.status = 'idle'
        release?.()
        release = undefined
      }
    },
  }
}

/**
 * A cordis-shaped context for the host tests.
 * @param services - optional service lookups (`fs`, `dshHomePath`, …).
 * @returns the context, its dispatch, and the command registry.
 */
export function createFakeContext(services: ReadonlyMap<string, unknown> = new Map()) {
  const handlers = new Map<string, Handler[]>()
  const commands = new Map<string, { name: string; handler: (invocation: unknown) => unknown }>()
  const context = {
    logger: { warn(): void {}, info(): void {} },
    on(event: string, handler: Handler, options?: { readonly prepend?: boolean }): () => void {
      const list = handlers.get(event) ?? []
      // Cordis runs a waterfall in registration order, and `prepend` unshifts.
      // Honouring it keeps the stub's order the hosted order for the tests that
      // deliberately compose listeners around the plugin.
      if (options?.prepend === true) list.unshift(handler)
      else list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event)
        const index = current?.indexOf(handler) ?? -1
        if (index >= 0) current?.splice(index, 1)
      }
    },
    effect(factory: () => (() => void) | void): void { factory() },
    get(name: string): unknown { return services.get(name) },
    commands: {
      register(command: { name: string; handler: (invocation: unknown) => unknown }): () => void {
        commands.set(command.name, command)
        return () => { commands.delete(command.name) }
      },
    },
  }
  const dispatch: Dispatcher = {
    handlers,
    waterfall: async (event, payload, fallback) => {
      const list = handlers.get(event) ?? []
      let index = 0
      const next = async (): Promise<unknown> => (index < list.length
        ? await (list[index++] as Handler)(payload, next)
        : await fallback())
      return await next() as never
    },
  }
  return { context, dispatch, handlers, commands }
}

/**
 * Run one registered `/redo` handler the way the command dispatcher does.
 * @param commands - the fake context's command registry.
 * @param agent - agent the invocation is for.
 * @param rawInput - the text after the verb.
 * @returns the handler's normalized result.
 */
export async function runRedo(
  commands: ReadonlyMap<string, { handler: (invocation: unknown) => unknown }>,
  agent: unknown,
  rawInput: string,
): Promise<{ kind: 'success' | 'error'; text?: string; sourceEventSeq?: number }> {
  const command = commands.get('redo')
  if (command === undefined) throw new Error('the /redo command was not registered')
  return await command.handler({
    agent,
    rawInput,
    commandId: 'test-command',
    attachments: [],
    signal: new AbortController().signal,
  }) as { kind: 'success' | 'error'; text?: string; sourceEventSeq?: number }
}
