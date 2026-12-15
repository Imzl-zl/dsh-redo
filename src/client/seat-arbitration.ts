/**
 * Capability-driven arbitration between `conversation.chat.user-actions` and
 * `conversation.chat.turnTail`.
 *
 * Both supported hosts (`0.2.2-rc.5` and `0.3.0-rc.1`) ship the identical
 * `SlotRegistry.inject(key, cb)` declaration-lifecycle mechanism:
 * - when `conversation.chat.user-actions` is declared (`0.3.0-rc.1`), `cb` runs
 *   synchronously (or upon later declaration), registers `RedoUserActions`, and
 *   activates {@link SeatPresence}; `RedoTurnTail` subscribes and returns `null`
 *   so zero duplicate buttons appear;
 * - when `conversation.chat.user-actions` is never declared (`0.2.2-rc.5` or a
 *   custom `user` renderer without that slot) or its declaration collapses,
 *   `SeatPresence` stays/returns `false` and `RedoTurnTail` renders the fallback.
 *
 * Zero semver checks, zero `try/catch` slot probes, zero `SlotMap` merges.
 *
 * Note: capability-driven dual-slot arbitration — see .agents/notes/implemented/2026-12-14-capability-slot-and-confirm-policy.md
 *
 * @module dsh-redo/client/seat-arbitration
 */

import type { ComponentType } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** Standard session-scoped runtime props shared by both chat seats on both hosts. */
export type SessionSlotRuntimeProps = Omit<PropsRuntime<'conversation.chat.turnTail'>, 'turn' | 'seq' | 'openFile'>

/** Full props handed to one `conversation.chat.user-actions` entry. */
export type UserActionsSeatProps<TInjected extends Record<string, unknown>> =
  SessionSlotRuntimeProps
  & { readonly messageId: string }
  & InjectFace<TInjected>
  & PropsLocale<'redo'>

/**
 * Narrow registration face for the optional `conversation.chat.user-actions` slot.
 *
 * `0.3.0-rc.1` merges `'conversation.chat.user-actions'` into `SlotMap` while
 * `0.2.2-rc.5` does not. Typing this boundary via a narrow local interface
 * keeps both host type graphs compiling cleanly with zero `any` and zero double
 * `unknown` casts.
 */
export interface OptionalUserActionsSlots<TInjected extends Record<string, unknown>> {
  inject(key: 'conversation.chat.user-actions', callback: () => (() => void) | void): () => void
  register(
    definition: {
      readonly name: 'conversation.chat.user-actions'
      readonly id: string
      readonly locale: 'redo'
      readonly inject: (sessionId: string) => TInjected
    },
    component: ComponentType<UserActionsSeatProps<TInjected>>,
  ): () => void
}

/** Shared observable indicating whether the preferred `user-actions` seat is active. */
export interface SeatPresence {
  /** Subscribe to active/inactive transitions. */
  readonly subscribe: (listener: () => void) => () => void
  /** @returns true while at least one `user-actions` declaration is live. */
  readonly isActive: () => boolean
  /**
   * Claim one active declaration; returns an idempotent disposer that releases
   * only this claim token.
   */
  readonly activate: () => () => void
}

/** Create one plugin-lifetime {@link SeatPresence} store. */
export function createSeatPresence(): SeatPresence {
  const active = new Set<object>()
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isActive: () => active.size > 0,
    activate: () => {
      const token = {}
      const wasActive = active.size > 0
      active.add(token)
      if (!wasActive) notify()
      return () => {
        if (!active.delete(token)) return
        if (active.size === 0) notify()
      }
    },
  }
}

/** Structural runtime guard for the optional `user-actions` slot API. */
function isOptionalUserActionsSlots<TInjected extends Record<string, unknown>>(
  slots: object,
): slots is OptionalUserActionsSlots<TInjected> {
  const candidate = slots as Partial<OptionalUserActionsSlots<TInjected>>
  return typeof candidate.inject === 'function' && typeof candidate.register === 'function'
}

/**
 * Subscribe to the optional `conversation.chat.user-actions` slot declaration
 * lifecycle and couple it to `presence`.
 *
 * @param slots - `ctx.slots` from the client context.
 * @param presence - shared arbitration store read by `RedoTurnTail`.
 * @param definition - id, locale, and session injector for `RedoUserActions`.
 * @param component - the `RedoUserActions` component.
 * @returns disposer for the slot injection.
 */
export function wireUserActionsSeat<TInjected extends Record<string, unknown>>(
  slots: object,
  presence: SeatPresence,
  definition: {
    readonly id: string
    readonly locale: 'redo'
    readonly inject: (sessionId: string) => TInjected
  },
  component: ComponentType<UserActionsSeatProps<TInjected>>,
): () => void {
  if (!isOptionalUserActionsSlots<TInjected>(slots)) return () => {}
  return slots.inject('conversation.chat.user-actions', () => {
    const unregister = slots.register(
      { name: 'conversation.chat.user-actions', ...definition },
      component,
    )
    const release = presence.activate()
    return () => {
      release()
      unregister()
    }
  })
}
