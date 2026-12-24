/**
 * Resolve one client Remote namespace across Cordis service-key generations.
 *
 * DSH `0.3.0-rc.3` .. `rc.5` (cordis `4.2.1`) registers a Remote namespace as the
 * associated service `remote.<namespace>`. DSH `0.4.0-alpha.1` (cordis
 * `4.2.2-alpha.3`) moves associated service keys to `remote:<namespace>` and keeps
 * only a temporary dot-to-colon normalizer that a later breaking release removes.
 *
 * The lookup reads the canonical colon key first and falls back to the legacy dot
 * spelling through `ctx.get()` only. It never declares an associated key in
 * `inject`: a key this Cordis does not know would keep the whole plugin fiber
 * pending forever, and `get` already answers `undefined` for an absent service.
 *
 * @module dsh-redo/client/remote-namespace
 */

/** The part of a Cordis context this lookup needs. */
interface ServiceLookup {
  readonly get?: (name: string) => unknown
}

/**
 * Read one Remote namespace service from the client context.
 *
 * @param ctx - client context carrying `get`.
 * @param namespace - the Remote namespace name without the `remote:` prefix.
 * @returns the namespace service, or undefined when this composition has none.
 */
export function remoteNamespaceOf<T>(ctx: object, namespace: string): T | undefined {
  const get = (ctx as ServiceLookup).get
  if (typeof get !== 'function') return undefined
  const current = get.call(ctx, `remote:${namespace}`)
  if (current !== undefined && current !== null) return current as T
  const legacy = get.call(ctx, `remote.${namespace}`)
  return legacy === undefined || legacy === null ? undefined : legacy as T
}
