/**
 * Resolve one client Remote namespace across Cordis service-key generations.
 *
 * DSH `0.3.0-rc.3` .. `rc.5` (cordis `4.2.1`) registers a Remote namespace as the
 * associated service `remote.<namespace>`. DSH `0.4.0-alpha.1` through alpha.3
 * (cordis `4.2.2-alpha.3` and `4.2.2-alpha.4`) and `0.4.0-rc.1` (cordis `4.3.0`)
 * use the associated service `remote:<namespace>`.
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

export function clientServiceOf<T>(ctx: object, name: string): T | undefined {
  const lookup = ctx as ServiceLookup
  return (lookup.get?.(name) ?? undefined) as T | undefined
}

/**
 * Read one Remote namespace service from the client context.
 *
 * @param ctx - client context carrying `get`.
 * @param namespace - the Remote namespace name without the `remote:` prefix.
 * @returns the namespace service, or undefined when this composition has none.
 */
export function remoteNamespaceOf<T>(ctx: object, namespace: string): T | undefined {
  return clientServiceOf<T>(ctx, `remote:${namespace}`) ?? clientServiceOf<T>(ctx, `remote.${namespace}`)
}
