/**
 * Plugin configuration validation and defaults.
 *
 * Hand-written standard-schema validation keeps the zero-runtime-dependency
 * contract (`@deepseek-ai/cordis` only reads `Config['~standard'].validate`).
 * Every invalid or out-of-range setting throws `TypeError` instead of silently
 * falling back to defaults.
 *
 * @module dsh-redo/config
 */

/** Largest file one snapshot copy stores by default (2 MiB). */
const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024

/** Default Turn snapshots kept per Session, matching Claude Code's rewind menu. */
const DEFAULT_KEEP_TURNS = 100

/** Default age after which a Session's snapshots are swept, matching `cleanupPeriodDays`. */
const DEFAULT_KEEP_DAYS = 30

/** Largest accepted snapshot copy (64 MiB), so a typo cannot turn the store into a disk bomb. */
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024

/** Upper bound on configured read-only tool names to prevent unbounded tables. */
const MAX_READ_ONLY_TOOLS = 128

/**
 * Built-in DSH read-only file/search tools verified from source to have no disk
 * write path.
 *
 * `glob` and `grep` invoke read-only ripgrep without emitting `fs/observed`;
 * `read` and `read_image` emit `fs/observed` only on success and skip it when
 * failing early on directories, binaries, or bad arguments. Exempting these
 * four names keeps plain read/search Turns and mixed `grep`+`edit` Turns
 * provably complete while leaving shells, code runners, `str_replace_editor`,
 * MCP, and unknown tools fail-closed. Set `config.readOnlyTools: []` in the
 * profile to disable name-based exemption completely.
 *
 * ToolSearch only reads its in-memory catalog and marks discovered schemas; it
 * does not execute the tools it finds or write workspace files. Its default
 * name and both documented collision fallbacks are exempt so the search call
 * does not appear as an opaque tool beside the real deferred `mcp__…` call.
 */
export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  'read',
  'read_image',
  'glob',
  'grep',
  'tool_search',
  'deferred_tool_search',
  'mcp_tool_search',
]

/**
 * User-editable plugin settings.
 *
 * A profile sets these in `cordis.patch.yml` under the `redo` entry, which is
 * how every DSH plugin takes configuration.
 */
export interface Config {
  /** Turns per Session whose snapshot survives; older ones are swept. */
  keepTurns?: number
  /** Days after a Session's last write before its snapshots are swept. */
  keepDays?: number
  /** Inclusive byte cap on one stored file copy. */
  maxFileBytes?: number
  /**
   * Tool names explicitly trusted not to bypass `ctx.fs` to mutate disk.
   * Defaults to {@link DEFAULT_READ_ONLY_TOOLS}; set `[]` to disable name-based
   * exemption entirely.
   */
  readOnlyTools?: readonly string[]
}

/** One resolved, validated settings value. */
export interface ResolvedConfig {
  readonly keepTurns: number
  readonly keepDays: number
  readonly maxFileBytes: number
  readonly readOnlyTools: readonly string[]
}

/**
 * Validate and deduplicate `config.readOnlyTools`.
 * @param candidate - raw value from the profile config.
 * @returns a fresh deduplicated list of tool names in first-seen order.
 * @throws TypeError when malformed or past the entry cap.
 */
function resolveReadOnlyTools(candidate: unknown): readonly string[] {
  if (candidate === undefined) return [...DEFAULT_READ_ONLY_TOOLS]
  if (!Array.isArray(candidate) || candidate.length > MAX_READ_ONLY_TOOLS) {
    throw new TypeError(`redo: config.readOnlyTools must be an array of at most ${String(MAX_READ_ONLY_TOOLS)} non-empty tool names`)
  }
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of candidate) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new TypeError('redo: config.readOnlyTools entries must be non-empty strings')
    }
    if (!seen.has(item)) {
      seen.add(item)
      unique.push(item)
    }
  }
  return unique
}

/**
 * Validate one raw `Config` value.
 *
 * Every bound is checked: a negative, non-integer, or malformed value is a
 * configuration error, not something to silently coerce.
 *
 * @param raw - the raw config, as the loader received it.
 * @returns the resolved settings with defaults applied.
 * @throws TypeError when a value is present but outside its accepted range.
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new TypeError('redo: config must be an object')
  }
  const value = (raw ?? {}) as Config
  const number = (name: 'keepTurns' | 'keepDays' | 'maxFileBytes', fallback: number, min: number, max: number): number => {
    const candidate = value[name]
    if (candidate === undefined) return fallback
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < min || candidate > max) {
      throw new TypeError(`redo: config.${name} must be an integer in [${String(min)}, ${String(max)}]`)
    }
    return candidate
  }
  return {
    keepTurns: number('keepTurns', DEFAULT_KEEP_TURNS, 1, 10_000),
    keepDays: number('keepDays', DEFAULT_KEEP_DAYS, 1, 3650),
    maxFileBytes: number('maxFileBytes', SNAPSHOT_MAX_BYTES, 1, MAX_SNAPSHOT_BYTES),
    readOnlyTools: resolveReadOnlyTools(value.readOnlyTools),
  }
}

/** Standard-schema shape cordis validates a plugin config with. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-redo',
    validate: (value: unknown) => ({ value: resolveConfig(value) }),
  },
} as const
