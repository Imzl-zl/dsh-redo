/**
 * The page's side of the C2 read path: boot data, addresses, and one page reader.
 *
 * Three facts decide whether the evidence engine can answer anything:
 *
 * 1. **Where the store is.** Only the Host knows; it hands the root over in the
 *    official startup row (`src/boot.ts`), and only to the owner's page. Without
 *    it there is nothing to read — the page does not guess `$DSH_HOME`.
 * 2. **How to address a file.** The relative layout is the Host's own
 *    (`index-format.ts`), joined with the separator the Host reported. The page
 *    never invents a path.
 * 3. **How to read it.** Through the client's `workspaceFiles` service: a
 *    Session id and byte windows (`readBytes`). That call
 *    is authorized by the Session's own ACL, so a refusal is a normal answer.
 *
 * `workspaceFiles` is looked up **defensively** rather than injected: a cordis
 * `inject` entry has no optional form, so declaring it would keep the whole client
 * plugin — buttons, panel, hiding — waiting forever on a composition that does not
 * ship the service. The feature degrades to `unknown` instead, which is the same
 * answer a refused read gets.
 *
 * @module dsh-redo/client/index-source
 */

import type { WorkspaceByteReadOptions } from '@deepseek-ai/dsh-api-workspace-files/types'
import type { RemoteResult, TypertRegistryContract } from '@deepseek-ai/dsh-typert-protocol'
import { BOOT_GLOBAL, parseBootInfo, type RedoBootInfo } from '../boot.ts'
import { boundaryRelativePath, indexRelativePath } from '../index-format.ts'
import type { PageOutcome, ReadPage } from './index-evidence.ts'
import { turnHolding, type SurfaceEventLike } from './intervals.ts'
import { clientServiceOf, remoteNamespaceOf } from './remote-namespace.ts'

/** Binary payload shapes emitted by the supported and newer workspace-file transports. */
type WireBytes = Uint8Array | ArrayBuffer | { readonly arrayBuffer: () => Promise<ArrayBuffer> }

interface ByteWindow {
  readonly offset: number
  readonly data: WireBytes
  readonly eof: boolean
}

type PageResult = Extract<RemoteResult<ByteWindow>, { ok: true }> | { readonly ok: false; readonly error: unknown }

/** Normalize transport-owned binary payloads before the evidence engine sees them. */
async function normalizeBytes(data: WireBytes): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (typeof data === 'object' && data !== null && typeof data.arrayBuffer === 'function') {
    return new Uint8Array(await data.arrayBuffer())
  }
  throw new TypeError('workspaceFiles/readBytes returned an unsupported binary payload')
}

/**
 * The client's workspace file Remote, as far as this plugin needs it.
 *
 * The namespace lives at `remote:workspaceFiles` on DSH 0.4+ (legacy
 * `remote.workspaceFiles` on DSH 0.3; the host-side `workspaceFiles` service is a
 * different thing), and every call names the Session whose ACL authorizes it —
 * the same shape `remote:commands.execute` already has. There is no client-side
 * scopeOf: the Session id on the call is the authorization handle.
 */
export interface WorkspaceFilesFace<Address = string> {
  /**
   * Read a byte window of one file.
   * @param sessionId - the Session whose ACL the read must use.
   * @param address - local snapshot path in the negotiated wire format.
   * @param options - byte window; omitted means the whole file under the Host cap.
   * @param signal - cancellation.
   * @returns the window, with the offset it actually answered and whether it reached EOF.
   */
  readBytes(
    sessionId: string,
    address: Address,
    options: Pick<WorkspaceByteReadOptions, 'range'>,
    signal: AbortSignal,
  ): Promise<PageResult>
}

/**
 * Read the client `workspaceFiles` Remote namespace, if this composition has one.
 *
 * The namespace is read through `ctx.get()` **only** (see
 * {@link remoteNamespaceOf}), so this fiber never has to declare an associated
 * service key whose spelling differs between supported cordis generations. `get`
 * answers `undefined` for a service the context does not provide, which is the
 * "absent" this plugin wants; a context that cannot answer `get` is the same.
 *
 * @param ctx - client context.
 * @returns the namespace, or undefined when it is absent.
 */
export function workspaceFilesOf(ctx: object): WorkspaceFilesFace | undefined {
  const registry = clientServiceOf<TypertRegistryContract>(ctx, 'typert')
  const address = registry?.remotes.get('workspaceFiles/readBytes')?.parameters[1]?.wire
  if (address === 'path') return remoteNamespaceOf<WorkspaceFilesFace>(ctx, 'workspaceFiles')
  if (address !== 'location') return undefined
  const remote = remoteNamespaceOf<WorkspaceFilesFace<{ readonly path: string }>>(ctx, 'workspaceFiles')
  if (remote === undefined) return undefined
  return {
    readBytes: (sessionId, path, options, signal) => remote.readBytes(sessionId, { path }, options, signal),
  }
}

/**
 * Read this page's startup data off the global the Host assigned.
 *
 * @param globalValue - the value found at {@link BOOT_GLOBAL}, or undefined.
 * @returns the boot info, or null when the page has none (first load before the
 *   plugin was enabled, a reload that has not happened yet, or a foreign value).
 */
export function bootOf(globalValue: unknown): RedoBootInfo | null {
  return parseBootInfo(globalValue)
}

/**
 * Read this page's startup data from the live global.
 * @returns the boot info, or null when there is none.
 */
export function currentBootInfo(): RedoBootInfo | null {
  return bootOf((globalThis as Record<string, unknown>)[BOOT_GLOBAL])
}

/**
 * Turn one store-relative path into the absolute path a read names.
 *
 * The relative layout is `/`-separated by construction; the Host reports which
 * separator its own filesystem uses, and the page joins with that one so the path
 * is byte-identical to the one the Host wrote.
 *
 * @param boot - the page's startup data.
 * @param relative - a path from `index-format.ts`.
 * @returns the absolute path, or null when the page has no root.
 */
export function storePath(boot: RedoBootInfo, relative: string): string | null {
  if (boot.snapshotRoot === null) return null
  const joined = relative.split('/').join(boot.pathSeparator)
  return `${boot.snapshotRoot.replace(/[\\/]+$/u, '')}${boot.pathSeparator}${joined}`
}

/** The Turn span one message's confirmation covers. */
export interface TurnSpan {
  /** The Turn holding the message. */
  readonly fromTurn: number
  /** The last Turn the window shows as closed. */
  readonly throughTurn: number
}

/**
 * Resolve the Turn span a confirmation is about, from the Session's own window.
 *
 * The lower bound is the Turn that holds the message. The upper bound is the last
 * **closed** Turn in the window: an open Turn has no index yet, and counting the
 * visible turns instead would answer a narrower span than the retraction takes.
 * `undefined` means the window cannot say — the caller answers `unknown`.
 *
 * @param events - the Session's event window.
 * @param target - session seq of the message being retracted.
 * @returns the span, or undefined when it cannot be resolved.
 */
export function turnSpan(events: readonly SurfaceEventLike[], target: number): TurnSpan | undefined {
  const fromTurn = turnHolding(events, target)
  if (fromTurn === undefined) return undefined
  let throughTurn: number | undefined
  for (const event of events) {
    if (event.type !== 'turn/end') continue
    const turn = (event.data as { turn?: unknown } | undefined)?.turn
    if (typeof turn === 'number' && Number.isSafeInteger(turn)) throughTurn = turn
  }
  if (throughTurn === undefined || throughTurn < fromTurn) return undefined
  return { fromTurn, throughTurn }
}

/** How one page read ended, as the evidence engine wants it. */
function pageOutcome(error: unknown): PageOutcome {
  const record = typeof error === 'object' && error !== null ? error as { code?: unknown, message?: unknown } : {}
  if (record.code === 'workspace-file/not-found') return { kind: 'missing' }
  return {
    kind: 'denied',
    detail: typeof record.message === 'string' ? record.message : String(error),
  }
}

/**
 * Build the page reader one evidence query uses.
 *
 * Each page names the Session directly: the Remote authorizes per call, so there
 * is no scope to resolve, cache, or leak between queries.
 *
 * @param files - the client workspace files Remote.
 * @param sessionId - the Session whose ACL authorizes the read.
 * @param boot - the page's startup data.
 * @returns the reader the engine calls.
 */
export function makeReadPage(files: WorkspaceFilesFace, sessionId: string, boot: RedoBootInfo): ReadPage {
  return async (relative, offset, length, signal): Promise<PageOutcome> => {
    const path = storePath(boot, relative)
    if (path === null) {
      return { kind: 'denied', detail: 'this page was not given the snapshot store root' }
    }
    try {
      signal.throwIfAborted()
      const result = await files.readBytes(sessionId, path, { range: { offset, length } }, signal)
      if (result.ok === false) return pageOutcome(result.error)
      const page = result.value
      return { kind: 'page', offset: page.offset, data: await normalizeBytes(page.data), eof: page.eof }
    } catch (error: unknown) {
      return pageOutcome(error)
    }
  }
}
/**
 * Build the reader the evidence engine calls, from a boot value and a service.
 *
 * A page without boot data, or a composition without the file service, gets a
 * reader that refuses every file: that is what makes the engine answer `unknown`
 * rather than silently claiming a span has no snapshots.
 *
 * @param files - the client service, or undefined.
 * @param sessionId - the Session.
 * @param boot - the page's startup data, or null.
 * @returns a reader, and whether it can actually read.
 */
export function evidenceReadPage(
  files: WorkspaceFilesFace | undefined,
  sessionId: string,
  boot: RedoBootInfo | null,
): { readonly readPage: ReadPage, readonly available: boolean } {
  if (files === undefined || boot === null || boot.snapshotRoot === null) {
    return {
      available: false,
      readPage: async () => ({
        kind: 'denied',
        detail: files === undefined
          ? 'the workspaceFiles/readBytes service or its address protocol is unavailable'
          : 'this page was not given the snapshot store root',
      }),
    }
  }
  return { available: true, readPage: makeReadPage(files, sessionId, boot) }
}

export { boundaryRelativePath, indexRelativePath }
