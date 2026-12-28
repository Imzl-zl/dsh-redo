/**
 * DOM row hiding for retracted Turns and shadowed `/redo` command cards.
 *
 * The answer, tool cards, process rows, and usage lines of a retracted Turn are
 * official cells this plugin cannot replace, and any per-Turn action seat
 * unmounts with the Turn a retraction removes. {@link RedoVisibility} therefore
 * mounts in `conversation.input.dock` (which outlives every Turn), locates its
 * owning `[data-conversation-session]` wrapper without scanning `document`,
 * shares one discovery observer per wrapper across coordinators, and maintains
 * one reference-counted line observer per flow paired by claim token.
 *
 * @module dsh-redo/client/visibility
 */

import { createElement, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots'

/** One observer and candidate index per flow, shared by every mark pass. */
interface FlowMarks {
  readonly sources: Record<'turn' | 'command', Map<() => readonly (number | string)[], number>>
  readonly items: Set<Element>
  readonly marked: Set<Element>
  readonly observer: MutationObserver
  readonly refresh: (added?: readonly Element[]) => void
}

// Note: docs/adr/0001-performance-without-semantic-loss.md
const TURN_MARKS = new WeakMap<Element, FlowMarks>()
const FLOW_ITEMS = '[data-chat-turn], [data-chat-node-key]'
const FLOW_SLOT = '[data-slot="conversation.chat.flow"]'
/** The conversation wrapper that names the Session a flow belongs to. */
const CONVERSATION_SESSION = '[data-conversation-session]'

/**
 * Flows one Session's marks currently hold, per Session.
 *
 * `claims` counts live coordinators keyed by an opaque per-mount token;
 * `registered` records, per flow, which claims installed readers on it so each
 * cleanup removes only the exact reader pair it added.
 */
const MARKED_FLOWS = new Map<string, { claims: Set<object>; registered: Map<Element, Set<object>> }>()

/** The two readers one Session publishes for the mark observer. */
export interface SessionReaders {
  /** Turn numbers a retraction reached into. */
  readonly hiddenTurns: () => readonly number[]
  /** `data-chat-node-key` suffixes of retracted command cards. */
  readonly shadowedCommandKeys: () => readonly string[]
}

/** What the visibility coordinator's seat is given. */
export interface RedoVisibilityInjected {
  /** Session whose flows the coordinator reconciles. */
  readonly sessionId: SessionId
  /** Observe this Session's shadowed intervals and hidden Turns. */
  readonly subscribeSuperseded: (listener: () => void) => () => void
  /** @returns the table revision, the `useSyncExternalStore` snapshot. */
  readonly supersededRevision: () => number
  /** @returns the Turn numbers to hide, ascending. */
  readonly hiddenTurns: () => readonly number[]
  /** @returns the command-card key suffixes to hide. */
  readonly shadowedCommandKeys: () => readonly string[]
}

/** Full props of the visibility seat. */
export type RedoVisibilityProps = InjectFace<RedoVisibilityInjected>

/** Re-read one already-claimed flow against its current readers. */
function refreshMark(flow: Element): void {
  TURN_MARKS.get(flow)?.refresh()
}

/**
 * Retain a visibility reader. Shared readers are counted, and different readers
 * contribute a union: releasing one cell cannot undo a surviving cell's marks.
 * The initial index costs one flow query; mutations only inspect added subtrees.
 */
function markTurn(flow: Element, kind: 'turn' | 'command', read: () => readonly (number | string)[]): void {
  let state = TURN_MARKS.get(flow)
  if (state === undefined) {
    const sources: FlowMarks['sources'] = { turn: new Map(), command: new Map() }
    const items = new Set<Element>()
    const marked = new Set<Element>()
    let turns = new Set<string>()
    let commands = new Set<string>()
    const releaseMark = (item: Element): void => {
      if (!marked.delete(item)) return
      const currentFlow = item.closest(FLOW_SLOT)
      if (currentFlow !== null && currentFlow !== flow && TURN_MARKS.get(currentFlow)?.marked.has(item)) return
      item.removeAttribute('data-dsh-redo-hidden')
    }
    const same = (left: Set<string>, right: Set<string>) =>
      left.size === right.size && [...left].every(key => right.has(key))
    const refresh = (added: readonly Element[] = []) => {
      const nextTurns = new Set<string>()
      const nextCommands = new Set<string>()
      for (const get of sources.turn.keys()) {
        for (const turn of get()) {
          const key = String(turn)
          if (/^\d+$/u.test(key)) nextTurns.add(key)
        }
      }
      for (const get of sources.command.keys()) {
        for (const key of get()) nextCommands.add(String(key))
      }
      const changed = !same(turns, nextTurns) || !same(commands, nextCommands)
      turns = nextTurns
      commands = nextCommands
      for (const item of changed ? items : added) {
        if (item.closest(FLOW_SLOT) !== flow) {
          items.delete(item)
          releaseMark(item)
          continue
        }
        const nodeKey = item.getAttribute('data-chat-node-key')
        // The host can position a log-only command in whichever Turn was open
        // when it ran. Its card has an independent lifecycle and outcome.
        const kind = item.getAttribute('data-chat-flow-kind')
        const commandRow = kind === 'command' || kind === 'command-input' || kind === 'manual-compaction'
        const hide = (!commandRow && turns.has(item.getAttribute('data-chat-turn') ?? ''))
          || (nodeKey !== null && [...commands].some(key => nodeKey.endsWith(key)))
        if (hide && !marked.has(item)) {
          item.setAttribute('data-dsh-redo-hidden', '')
          marked.add(item)
        } else if (!hide) releaseMark(item)
      }
    }
    const candidates = (node: Element): Element[] => [
      ...node.matches(FLOW_ITEMS) ? [node] : [],
      ...node.querySelectorAll(FLOW_ITEMS),
    ].filter(item => item.closest(FLOW_SLOT) === flow)
    const observer = new MutationObserver(records => {
      const added: Element[] = []
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue
          for (const item of items) {
            if (item !== node && !node.contains(item)) continue
            items.delete(item)
            releaseMark(item)
          }
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          for (const item of candidates(node)) {
            items.add(item)
            added.push(item)
          }
        }
      }
      refresh(added)
    })
    for (const item of flow.querySelectorAll(FLOW_ITEMS)) {
      if (item.closest(FLOW_SLOT) === flow) items.add(item)
    }
    state = { sources, items, marked, observer, refresh }
    TURN_MARKS.set(flow, state)
    observer.observe(flow, { childList: true, subtree: true })
  }
  const readers = state.sources[kind]
  readers.set(read, (readers.get(read) ?? 0) + 1)
  state.refresh()
}

/** Release one reader's claim; disconnect and clear marks after the last cell. */
function unmarkTurn(flow: Element, kind: 'turn' | 'command', read: () => readonly (number | string)[]): void {
  const state = TURN_MARKS.get(flow)
  if (state === undefined) return
  const readers = state.sources[kind]
  const held = readers.get(read) ?? 0
  if (held > 1) readers.set(read, held - 1)
  else readers.delete(read)
  state.refresh()
  if (state.sources.turn.size !== 0 || state.sources.command.size !== 0) return
  state.observer.disconnect()
  TURN_MARKS.delete(flow)
}

/** Sync one claim's marks onto the flows its conversation wrapper renders. */
function syncSessionMarks(sessionId: string, readers: SessionReaders, token: object, root: Element): void {
  const state = MARKED_FLOWS.get(sessionId) ?? { claims: new Set<object>(), registered: new Map<Element, Set<object>>() }
  MARKED_FLOWS.set(sessionId, state)
  const rendered = new Set<Element>()
  for (const flow of root.querySelectorAll(FLOW_SLOT)) {
    const owner = flow.closest(CONVERSATION_SESSION)
    if (owner?.getAttribute('data-conversation-session') === sessionId) rendered.add(flow)
  }
  for (const [flow, tokens] of state.registered) {
    if (rendered.has(flow)) continue
    if (!tokens.delete(token)) continue
    unmarkTurn(flow, 'turn', readers.hiddenTurns)
    unmarkTurn(flow, 'command', readers.shadowedCommandKeys)
    if (tokens.size === 0) state.registered.delete(flow)
  }
  for (const flow of rendered) {
    const tokens = state.registered.get(flow) ?? new Set<object>()
    if (tokens.has(token)) {
      refreshMark(flow)
      continue
    }
    markTurn(flow, 'turn', readers.hiddenTurns)
    markTurn(flow, 'command', readers.shadowedCommandKeys)
    tokens.add(token)
    state.registered.set(flow, tokens)
  }
}

/** One conversation wrapper's flow discovery, shared by every coordinator in it. */
interface Discovery {
  readonly observer: MutationObserver
  readonly claims: Map<object, () => void>
}

/** Discovery observers, one per conversation wrapper. */
const DISCOVERIES = new WeakMap<Element, Discovery>()

/** Get or create the single shared discovery observer for one conversation wrapper. */
function discoveryFor(root: Element): Discovery {
  const existing = DISCOVERIES.get(root)
  if (existing !== undefined) return existing
  const claims = new Map<object, () => void>()
  const observer = new MutationObserver((records) => {
    let flowsChanged = false
    for (const record of records) {
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof Element)) continue
        if (node.matches(FLOW_SLOT) || node.querySelector(FLOW_SLOT) !== null) {
          flowsChanged = true
          break
        }
      }
      if (flowsChanged) break
    }
    if (!flowsChanged) return
    for (const sync of [...claims.values()]) sync()
  })
  observer.observe(root, { childList: true, subtree: true })
  const discovery: Discovery = { observer, claims }
  DISCOVERIES.set(root, discovery)
  return discovery
}

/** Stop watching one wrapper once its last claim released. */
function releaseDiscovery(root: Element, discovery: Discovery): void {
  if (discovery.claims.size > 0) return
  discovery.observer.disconnect()
  if (DISCOVERIES.get(root) === discovery) DISCOVERIES.delete(root)
}

/** One mounted coordinator's ownership of its Session's marks. */
interface MarksClaim {
  sync(): void
  readonly discovery: Discovery
  readonly root: Element
  release(): void
}

/** Claim a Session's marks for one coordinator instance. */
function retainSessionMarks(sessionId: string, readers: SessionReaders, root: Element): MarksClaim {
  const state = MARKED_FLOWS.get(sessionId) ?? { claims: new Set<object>(), registered: new Map<Element, Set<object>>() }
  const token = {}
  state.claims.add(token)
  MARKED_FLOWS.set(sessionId, state)
  const discovery = discoveryFor(root)
  const sync = (): void => { syncSessionMarks(sessionId, readers, token, root) }
  discovery.claims.set(token, sync)
  return {
    sync,
    discovery,
    root,
    release: () => {
      if (!state.claims.delete(token)) return
      discovery.claims.delete(token)
      for (const [flow, tokens] of state.registered) {
        if (!tokens.delete(token)) continue
        unmarkTurn(flow, 'turn', readers.hiddenTurns)
        unmarkTurn(flow, 'command', readers.shadowedCommandKeys)
        if (tokens.size === 0) state.registered.delete(flow)
      }
      releaseDiscovery(root, discovery)
      if (state.claims.size === 0) MARKED_FLOWS.delete(sessionId)
    },
  }
}

/**
 * Keep a Session's retracted Turns and shadowed command cards off the screen.
 * Mounted in `conversation.input.dock`; renders only a hidden anchor span to
 * locate its owning conversation wrapper without scanning `document`.
 */
export function RedoVisibility({
  sessionId, subscribeSuperseded, supersededRevision, hiddenTurns, shadowedCommandKeys,
}: RedoVisibilityProps) {
  const revision = useSyncExternalStore(subscribeSuperseded, supersededRevision)
  const readers = useMemo<SessionReaders>(
    () => ({ hiddenTurns, shadowedCommandKeys }),
    [hiddenTurns, shadowedCommandKeys],
  )
  const marker = useRef<HTMLSpanElement>(null)
  const claim = useRef<MarksClaim | undefined>(undefined)

  useLayoutEffect(() => {
    const element = marker.current
    const root = element === null ? null : element.closest(CONVERSATION_SESSION)
    if (root === null) return
    const owned = retainSessionMarks(sessionId, readers, root)
    claim.current = owned
    owned.sync()
    return () => {
      claim.current = undefined
      owned.release()
    }
  }, [sessionId, readers])

  useLayoutEffect(() => {
    claim.current?.sync()
  }, [sessionId, readers, revision])

  return createElement('span', { ref: marker, hidden: true, 'aria-hidden': 'true' })
}
