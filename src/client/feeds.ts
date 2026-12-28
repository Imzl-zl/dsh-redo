/**
 * Per-Session reactive feeds over the Host's client Session binding, event
 * window, and Chat conversation projection.
 *
 * The controller drops and re-materializes a Session whenever its last view
 * unmounts and reopens, replacing both `eventSource` and `session`. Every feed
 * here rebinds through `sessions.retainInfo(id).subscribe` so subscriptions
 * never stay stranded on a retired Session generation.
 *
 * @module dsh-redo/client/feeds
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionEventSource, SessionEventWindow, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

import { hideCommandCard } from './command-cards.ts'
import {
  covers, deriveHiddenTurns, deriveRewinds,
  type RewindIndex, type SurfaceEventLike,
} from './intervals.ts'

/** One live Session binding: its running-state store and its loaded event window. */
export interface ClientBinding {
  readonly session: SessionFace
  /** Loaded event window: where a retraction's shadowed interval is durable. */
  readonly eventSource: SessionEventSource
}

/**
 * The client Session service face this plugin uses.
 *
 * The host `@deepseek-ai/dsh-session` types merge a `sessions` Context key of
 * their own, so browser modules read the controller's client service through
 * this narrow interface.
 */
export interface ClientSessionsFace {
  binding(id: SessionId): ClientBinding | undefined
  retainInfo(id: SessionId): {
    readonly getSnapshot: () => unknown
    readonly subscribe: (listener: () => void) => () => void
  }
  scope(id: SessionId): Context | undefined
}

/** Read the client Session service face off the root context. */
export function clientSessions(ctx: Context): ClientSessionsFace {
  return ctx.sessions as unknown as ClientSessionsFace
}

/** One Session's live binding generation, as cached feeds observe it. */
export interface BindingWatch {
  readonly current: () => ClientBinding | undefined
  readonly subscribe: (listener: () => void) => () => void
}

/** One Session's shadowed-set feed, identity-stable so every seat shares it. */
export interface RangeFeed {
  readonly subscribe: (listener: () => void) => () => void
  readonly revision: () => number
}

/** One Session's running-state feed, notifying only on real boolean flips. */
export interface RunningSource {
  readonly subscribe: (listener: () => void) => () => void
  readonly isRunning: () => boolean
}

/** Public handle returned by {@link createSessionFeeds}. */
export interface SessionFeeds {
  readonly currentBinding: (id: string) => ClientBinding | undefined
  readonly runningSource: (id: string) => RunningSource
  readonly windowEvents: (id: string) => readonly SurfaceEventLike[]
  readonly rangeFeed: (id: string) => RangeFeed
  readonly isSupersededSeq: (sessionId: string, seq: number) => boolean
  readonly shadowedCommandKeys: (id: string) => () => readonly string[]
  readonly hiddenTurns: (id: string) => () => readonly number[]
  readonly dispose: () => void
}

/**
 * Create the per-plugin Session feed caches and subscription registry.
 * @param ctx - client root context.
 * @returns identity-stable per-Session readers and a single `dispose()` hook.
 */
export function createSessionFeeds(ctx: Context): SessionFeeds {
  const ranges = new Map<string, RewindIndex>()
  const hiddenTurnsBySession = new Map<string, readonly number[]>()
  const assemblyWarned = new Set<string>()
  const bindingWatches = new Map<string, BindingWatch>()
  const runningSources = new Map<string, RunningSource>()
  const rangeFeeds = new Map<string, RangeFeed>()
  const commandKeyReaders = new Map<string, () => readonly string[]>()
  const hiddenTurnReaders = new Map<string, () => readonly number[]>()
  // Note: docs/adr/0001-performance-without-semantic-loss.md
  const eventsByWindow = new WeakMap<SessionEventWindow, readonly SurfaceEventLike[]>()
  const watchStops: (() => void)[] = []

  const currentBinding = (id: string): ClientBinding | undefined => clientSessions(ctx).binding(id as SessionId)

  const isSupersededSeq = (sessionId: string, seq: number): boolean => {
    const rewinds = ranges.get(sessionId)
    return rewinds !== undefined && covers(rewinds.intervals, seq)
  }

  const bindingWatch = (id: string): BindingWatch => {
    const existing = bindingWatches.get(id)
    if (existing !== undefined) return existing
    let current = currentBinding(id)
    const listeners = new Set<() => void>()
    const sync = (): void => {
      const next = currentBinding(id)
      if (next === current) return
      current = next
      for (const listener of [...listeners]) listener()
    }
    watchStops.push(clientSessions(ctx).retainInfo(id as SessionId).subscribe(sync))
    const watch: BindingWatch = {
      current: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    bindingWatches.set(id, watch)
    return watch
  }

  const runningSource = (id: string): RunningSource => {
    const existing = runningSources.get(id)
    if (existing !== undefined) return existing
    const watch = bindingWatch(id)
    const listeners = new Set<() => void>()
    let running = watch.current()?.session.getSnapshot().running ?? false
    const notify = (): void => {
      const next = watch.current()?.session.getSnapshot().running ?? false
      if (next === running) return
      running = next
      for (const listener of [...listeners]) listener()
    }
    let subscribed: { readonly session: SessionFace; readonly stop: () => void } | undefined
    const rebind = (): void => {
      const session = watch.current()?.session
      if (subscribed?.session === session) return
      subscribed?.stop()
      subscribed = session === undefined ? undefined : { session, stop: session.subscribe(notify) }
      notify()
    }
    watchStops.push(watch.subscribe(rebind))
    watchStops.push(() => { subscribed?.stop(); subscribed = undefined })
    rebind()
    const source: RunningSource = {
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      isRunning: () => watch.current()?.session.getSnapshot().running ?? false,
    }
    runningSources.set(id, source)
    return source
  }

  const eventsInWindow = (snapshot: SessionEventWindow): readonly SurfaceEventLike[] => {
    const existing = eventsByWindow.get(snapshot)
    if (existing !== undefined) return existing
    const events: SurfaceEventLike[] = []
    for (const entry of snapshot.entries) {
      if (entry.type === 'event') events.push(entry.event)
    }
    eventsByWindow.set(snapshot, events)
    return events
  }

  const windowEvents = (id: string): readonly SurfaceEventLike[] => {
    const binding = currentBinding(id)
    return binding === undefined ? [] : eventsInWindow(binding.eventSource.getSnapshot())
  }

  const rangeFeed = (id: string): RangeFeed => {
    const existing = rangeFeeds.get(id)
    if (existing !== undefined) return existing
    let revision = 0
    const listeners = new Set<() => void>()
    const notify = (): void => {
      revision += 1
      for (const listener of listeners) listener()
    }
    const publish = (rewinds: RewindIndex, hidden: readonly number[], commandsChanged: boolean) => {
      const previous = ranges.get(id)?.bySource
      const previousHidden = hiddenTurnsBySession.get(id)
      const sameRanges = previous !== undefined
        && previous.size === rewinds.bySource.size
        && [...previous].every(([seq, range]) => {
          const next = rewinds.bySource.get(seq)
          return range.from === next?.from && range.to === next.to
        })
      const sameHidden = previousHidden !== undefined
        && previousHidden.length === hidden.length
        && previousHidden.every((turn, index) => turn === hidden[index])
      ranges.set(id, rewinds)
      hiddenTurnsBySession.set(id, hidden)
      if (sameRanges && sameHidden && !commandsChanged) return
      notify()
    }
    const watch = bindingWatch(id)
    let subscribed: { readonly source: SessionEventSource; readonly stop: () => void } | undefined
    let lastWindow: SessionEventWindow | undefined
    const affectsVisibility = (event: SurfaceEventLike): boolean => (
      event.type === 'turn/start' || event.type === 'turn/end'
      || event.type === 'user/message' || event.type === 'system/message'
      || (event.surfaceOp !== undefined && isSupersededSeq(id, event.seq))
    )
    const read = (): void => {
      const binding = watch.current()
      if (binding === undefined) {
        subscribed?.stop()
        subscribed = undefined
        lastWindow = undefined
        return
      }
      if (subscribed?.source !== binding.eventSource) {
        subscribed?.stop()
        lastWindow = undefined
        subscribed = { source: binding.eventSource, stop: binding.eventSource.subscribe(read) }
      }
      const snapshot: SessionEventWindow = binding.eventSource.getSnapshot()
      if (snapshot === lastWindow) return
      const previous = lastWindow
      lastWindow = snapshot
      const change = snapshot.change
      const commandsChanged = change.kind === 'replace' || change.kind === 'prepend'
        || (change.kind === 'append' && change.entries.some(entry => entry.type === 'event' && entry.event.type === 'command/done'))
      if (previous !== undefined && snapshot.revision === previous.revision + 1) {
        if (change.kind === 'append'
          && !change.entries.some(entry => entry.type === 'event' && affectsVisibility(entry.event))) {
          // A settled command changes its Chat node without changing the surface.
          if (commandsChanged) notify()
          return
        }
        if (change.kind === 'settle-assistant'
          && (change.entry === undefined || !affectsVisibility(change.entry.event))) return
      }
      const events = eventsInWindow(snapshot)
      const rewinds = deriveRewinds(events)
      publish(rewinds, deriveHiddenTurns(events, rewinds.intervals), commandsChanged)
    }
    watchStops.push(watch.subscribe(read))
    watchStops.push(() => { subscribed?.stop(); subscribed = undefined; lastWindow = undefined })
    const feed: RangeFeed = {
      subscribe: (listener) => {
        read()
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      revision: () => revision,
    }
    read()
    rangeFeeds.set(id, feed)
    return feed
  }

  const warnUnassembled = (id: string): void => {
    if (assemblyWarned.has(id)) return
    const binding = currentBinding(id)
    if (binding === undefined) return
    let events = 0
    for (const entry of binding.eventSource.getSnapshot().entries) {
      if (entry.type !== 'event') continue
      const kind = entry.event.type
      if (kind === 'user/message' || kind === 'assistant/message' || kind === 'command/run' || kind === 'turn/start') {
        events += 1
      }
    }
    if (events === 0) return
    assemblyWarned.add(id)
    console.warn(
      `[dsh-redo] session ${id}: the chat Conversation is not assembled (${events} conversation events, no nodes),`
      + ' so a retracted command card cannot be hidden. A view must retain the Session with'
      + ' `{ facets: { conversation: true } }`.',
    )
  }

  const shadowedCommandKeys = (id: string): (() => readonly string[]) => {
    const existing = commandKeyReaders.get(id)
    if (existing !== undefined) return existing
    let previous: unknown
    let previousRevision = -1
    let keys: readonly string[] = []
    const clear = (): void => { previous = undefined; previousRevision = -1; keys = [] }
    watchStops.push(bindingWatch(id).subscribe(clear))
    watchStops.push(clear)
    const read = (): readonly string[] => {
      const snapshot = ctx.uiConversation.binding(id as SessionId).target('chat').getSnapshot()
      if (snapshot === undefined) {
        clear()
        warnUnassembled(id)
        return keys
      }
      const revision = rangeFeed(id).revision()
      if (snapshot === previous && revision === previousRevision) return keys
      const nodes = snapshot.nodes.values()
      if (nodes.length === 0) {
        clear()
        warnUnassembled(id)
        return keys
      }
      const next: string[] = []
      const bySource = ranges.get(id)?.bySource
      const ownsRewind = (target: number, seq: number): boolean => bySource?.get(seq)?.from === target
      for (const value of nodes) {
        const key = hideCommandCard(value, ownsRewind)
        if (key !== undefined) next.push(key)
      }
      previous = snapshot
      previousRevision = revision
      keys = next
      return keys
    }
    commandKeyReaders.set(id, read)
    return read
  }

  const hiddenTurns = (id: string): (() => readonly number[]) => {
    const existing = hiddenTurnReaders.get(id)
    if (existing !== undefined) return existing
    const read = (): readonly number[] => {
      rangeFeed(id)
      return hiddenTurnsBySession.get(id) ?? []
    }
    hiddenTurnReaders.set(id, read)
    return read
  }

  const dispose = (): void => {
    for (const stop of watchStops) stop()
    watchStops.length = 0
    ranges.clear()
    hiddenTurnsBySession.clear()
    assemblyWarned.clear()
    bindingWatches.clear()
    runningSources.clear()
    rangeFeeds.clear()
    commandKeyReaders.clear()
    hiddenTurnReaders.clear()
  }

  return {
    currentBinding,
    runningSource,
    windowEvents,
    rangeFeed,
    isSupersededSeq,
    shadowedCommandKeys,
    hiddenTurns,
    dispose,
  }
}
