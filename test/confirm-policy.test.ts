/**
 * Single confirmation decision table and Host refusal localization.
 *
 * Pins every row of the 7-mode confirmation truth table (`resolveConfirmPolicy`),
 * the protocol-level Host refusal parser (`parseHostRefusal`), and bilingual
 * client rendering (`localizeFailure`) with verbatim pass-through for unknown
 * diagnostics.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseHostRefusal, RETRY_NOT_ADMITTED } from '../src/protocol.ts'
import { localizeFailure, resolveConfirmPolicy } from '../src/client/confirm-policy.ts'
import { en, zh, type RedoKey } from '../src/client/locales.ts'
import type { IndexEvidence } from '../src/client/index-evidence.ts'
import type { PendingAction } from '../src/client/operations.ts'

/** Minimal pending action for policy evaluation. */
function pending(fileChanges: PendingAction['fileChanges'] = 'unknown'): Pick<PendingAction, 'fileChanges'> {
  return { fileChanges }
}

/** Build a real translator over `zh` or `en`. */
function translator(dict: Record<RedoKey, string>) {
  return (key: RedoKey, params?: Record<string, unknown>): string => {
    const template = dict[key]
    if (params === undefined) return template
    return Object.entries(params).reduce(
      (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
      template,
    )
  }
}

test('resolveConfirmPolicy: fileChanges === none always resolves to none with zero file actions', () => {
  const cases: readonly (IndexEvidence | undefined)[] = [
    undefined,
    { state: 'available', candidates: 2, integrity: { kind: 'complete' } },
    { state: 'unknown', candidates: 0, integrity: { kind: 'unknown', detail: 'denied' } },
    { state: 'no-snapshot', candidates: 0, integrity: { kind: 'complete' }, reason: 'plain' },
  ]
  for (const evidence of cases) {
    assert.deepEqual(resolveConfirmPolicy(pending('none'), evidence), {
      mode: 'none',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: undefined,
    })
  }
})

test('resolveConfirmPolicy: evidence === undefined resolves to checking without flashing file buttons', () => {
  for (const fileChanges of ['changed', 'unknown'] as const) {
    assert.deepEqual(resolveConfirmPolicy(pending(fileChanges), undefined), {
      mode: 'checking',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: { key: 'confirm.snapshotsChecking' },
    })
  }
})

test('resolveConfirmPolicy: available enables both strict and loose restore with candidate count', () => {
  const evidence: IndexEvidence = { state: 'available', candidates: 4, integrity: { kind: 'complete' } }
  assert.deepEqual(resolveConfirmPolicy(pending('changed'), evidence), {
    mode: 'available',
    allowStrictRestore: true,
    allowLooseRestore: true,
    note: { key: 'confirm.snapshots', params: { count: 4 } },
  })
})

test('resolveConfirmPolicy: carries the index path preview when paths were captured', () => {
  const paths: IndexEvidence['paths'] = [
    { path: '/work/a.txt', outcome: 'restore' },
    { path: '/work/b.txt', outcome: 'unverified' },
  ]
  const evidence: IndexEvidence = {
    state: 'available',
    candidates: 1,
    integrity: { kind: 'complete' },
    paths,
  }
  assert.deepEqual(resolveConfirmPolicy(pending('changed'), evidence).paths, paths)
  assert.equal(resolveConfirmPolicy(pending('changed'), {
    state: 'available',
    candidates: 1,
    integrity: { kind: 'complete' },
  }).paths, undefined)
})

test('resolveConfirmPolicy: no-snapshot(plain) resolves to clean with zero file actions', () => {
  const evidence: IndexEvidence = {
    state: 'no-snapshot',
    candidates: 0,
    integrity: { kind: 'complete' },
    reason: 'plain',
  }
  assert.deepEqual(resolveConfirmPolicy(pending('unknown'), evidence), {
    mode: 'clean',
    allowStrictRestore: false,
    allowLooseRestore: false,
    note: { key: 'confirm.snapshotsClean' },
  })
})

test('resolveConfirmPolicy: no-snapshot(tools-without-capture) resolves to unrestorable with zero file actions', () => {
  const evidence: IndexEvidence = {
    state: 'no-snapshot',
    candidates: 0,
    integrity: { kind: 'unknown', detail: 'turn 1 ran bash' },
    reason: 'tools-without-capture',
  }
  assert.deepEqual(resolveConfirmPolicy(pending('unknown'), evidence), {
    mode: 'unrestorable',
    allowStrictRestore: false,
    allowLooseRestore: false,
    note: { key: 'confirm.snapshotsNone' },
  })

  assert.deepEqual(resolveConfirmPolicy(pending('unknown'), {
    ...evidence,
    opaqueTools: ['bash', 'mcp__netcatty__exec'],
  }), {
    mode: 'unrestorable',
    allowStrictRestore: false,
    allowLooseRestore: false,
    note: {
      key: 'confirm.snapshotsNoneTools',
      toolNames: ['bash', 'mcp__netcatty__exec'],
    },
  })
})

test('resolveConfirmPolicy: partial hides strict restore and keeps loose restore with count', () => {
  const evidence: IndexEvidence = {
    state: 'partial',
    candidates: 2,
    integrity: { kind: 'unknown', detail: 'turn 2 ran bash' },
    detail: 'turn 2 ran bash',
  }
  assert.deepEqual(resolveConfirmPolicy(pending('changed'), evidence), {
    mode: 'partial',
    allowStrictRestore: false,
    allowLooseRestore: true,
    note: { key: 'confirm.snapshotsPartial', params: { count: 2 } },
  })
  assert.deepEqual(resolveConfirmPolicy(pending('changed'), {
    ...evidence,
    opaqueTools: ['bash', 'mcp__netcatty__exec'],
  }), {
    mode: 'partial',
    allowStrictRestore: false,
    allowLooseRestore: true,
    note: {
      key: 'confirm.snapshotsPartialTools',
      params: { count: 2 },
      toolNames: ['bash', 'mcp__netcatty__exec'],
    },
  })
})

test('resolveConfirmPolicy: unknown + swept or corrupt (0 candidates) resolves to unrestorable', () => {
  assert.deepEqual(
    resolveConfirmPolicy(pending('changed'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'swept', detail: 'turns before 5 were reclaimed by retention' },
    }),
    {
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: { key: 'confirm.snapshotsSwept' },
    },
  )
  assert.deepEqual(
    resolveConfirmPolicy(pending('changed'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'corrupt', detail: "turn 2's index is unreadable" },
    }),
    {
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: { key: 'confirm.snapshotsCorrupt' },
    },
  )
  assert.deepEqual(
    resolveConfirmPolicy(pending('changed'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'swept', detail: 'turns before 5 were reclaimed by retention' },
      opaqueTools: ['bash', 'mcp__netcatty__exec'],
    }),
    {
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: {
        key: 'confirm.snapshotsSweptTools',
        toolNames: ['bash', 'mcp__netcatty__exec'],
      },
    },
  )
  assert.deepEqual(
    resolveConfirmPolicy(pending('changed'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'corrupt', detail: "turn 2's index is unreadable" },
      opaqueTools: ['pwsh'],
    }),
    {
      mode: 'unrestorable',
      allowStrictRestore: false,
      allowLooseRestore: false,
      note: { key: 'confirm.snapshotsCorruptTools', toolNames: ['pwsh'] },
    },
  )
})

test('resolveConfirmPolicy: generic unknown keeps restore actions for submit-time Host verification', () => {
  assert.deepEqual(
    resolveConfirmPolicy(pending('unknown'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'unknown', detail: 'ACL denied' },
      detail: 'ACL denied',
    }),
    {
      mode: 'unknown',
      allowStrictRestore: true,
      allowLooseRestore: true,
      note: { key: 'confirm.snapshotsUnknown' },
    },
  )
})

test('resolveConfirmPolicy: unknown evidence still names tools already known to be unobserved', () => {
  assert.deepEqual(
    resolveConfirmPolicy(pending('unknown'), {
      state: 'unknown',
      candidates: 0,
      integrity: { kind: 'unknown', detail: 'one index is missing' },
      opaqueTools: ['mcp__netcatty__exec'],
      detail: 'one index is missing',
    }),
    {
      mode: 'unknown',
      allowStrictRestore: true,
      allowLooseRestore: true,
      note: {
        key: 'confirm.snapshotsUnknownTools',
        toolNames: ['mcp__netcatty__exec'],
      },
    },
  )
})

test('parseHostRefusal classifies every known Host refusal accurately', () => {
  assert.deepEqual(parseHostRefusal(RETRY_NOT_ADMITTED), { kind: 'retry-not-admitted' })

  assert.deepEqual(
    parseHostRefusal(
      'redo: cannot prove a complete file snapshot range for turn 3 (turn 3 ran bash, custom_mcp, whose file changes this store cannot see; those changes (terminal commands included) cannot be restored); the conversation was left unchanged and no file was written',
    ),
    {
      kind: 'incomplete-range',
      turn: 3,
      reason: 'opaque-tool',
      tools: 'bash, custom_mcp',
      detail: 'turn 3 ran bash, custom_mcp, whose file changes this store cannot see; those changes (terminal commands included) cannot be restored',
    },
  )

  const lateWrites = parseHostRefusal(
    'redo: cannot prove a complete file snapshot range for turn 2 (turn 2 was written to after it closed, so its record cannot describe everything it changed); the conversation was left unchanged and no file was written',
  )
  assert.equal(lateWrites?.kind, 'incomplete-range')
  if (lateWrites?.kind === 'incomplete-range') assert.equal(lateWrites.reason, 'late-writes')

  const unobserved = parseHostRefusal(
    'redo: cannot prove a complete file snapshot range for turn 4 (turn 4 was not observed from its start, so the store cannot prove it changed nothing); the conversation was left unchanged and no file was written',
  )
  assert.equal(unobserved?.kind, 'incomplete-range')
  if (unobserved?.kind === 'incomplete-range') assert.equal(unobserved.reason, 'unobserved')

  const selfRestored = parseHostRefusal(
    'redo: cannot prove a complete file snapshot range for turn 5 (turn 5 had its files restored by this plugin, and those writes are not in its snapshot); the conversation was left unchanged and no file was written',
  )
  assert.equal(selfRestored?.kind, 'incomplete-range')
  if (selfRestored?.kind === 'incomplete-range') assert.equal(selfRestored.reason, 'self-restored')

  const preCoverage = parseHostRefusal(
    'redo: cannot prove a complete file snapshot range for turn 1 (turn 1 was recorded before this plugin tracked what its tools could change, so the store cannot prove it left the files alone); the conversation was left unchanged and no file was written',
  )
  assert.equal(preCoverage?.kind, 'incomplete-range')
  if (preCoverage?.kind === 'incomplete-range') assert.equal(preCoverage.reason, 'pre-coverage')

  assert.deepEqual(
    parseHostRefusal('redo: turn 7 has no file snapshots; files changed by terminal commands cannot be restored'),
    { kind: 'no-snapshots', turn: 7 },
  )
  assert.deepEqual(
    parseHostRefusal('redo: the file snapshots for turn 1 were reclaimed by retention (turns before 4 were reclaimed by retention); nothing can be restored'),
    { kind: 'swept', turn: 1 },
  )
  assert.deepEqual(
    parseHostRefusal("redo: the file snapshots for turn 2 are unreadable (turn 2's index is unreadable); nothing can be restored"),
    { kind: 'corrupt', turn: 2 },
  )
  assert.deepEqual(
    parseHostRefusal('redo: cannot restore 2 of 3 files (1 × symlink, 1 × changed since the turn); the conversation was left unchanged and no file was written'),
    { kind: 'partial-skip', skipped: 2, total: 3, detail: '1 × symlink, 1 × changed since the turn' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: the snapshot store is owned by another Host process (pid 99 on box); file snapshots are read-only here'),
    { kind: 'store-readonly', reason: 'held', detail: 'pid 99 on box' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: file snapshots cannot be made exclusive in this process (EACCES); they are read-only here'),
    { kind: 'store-readonly', reason: 'unavailable', detail: 'EACCES' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: file snapshots are unavailable on this host'),
    { kind: 'store-readonly', reason: 'disabled' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: another redo operation is already running in this session; try again in a moment'),
    { kind: 'busy-or-raced', reason: 'busy' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: the session is still answering; try again once the turn has ended'),
    { kind: 'busy-or-raced', reason: 'running' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: another message is already queued; try again once it has been sent'),
    { kind: 'busy-or-raced', reason: 'queued' },
  )
  assert.deepEqual(
    parseHostRefusal('redo: a new message was sent first, so nothing was retracted'),
    { kind: 'busy-or-raced', reason: 'raced' },
  )

  assert.equal(parseHostRefusal('some unexpected diagnostic from upstream'), undefined)
  assert.equal(parseHostRefusal(undefined), undefined)
})

test('localizeFailure renders concise zh/en copy for Host refusals and passes unknown text verbatim', () => {
  const tZh = translator(zh)
  const tEn = translator(en)

  const opaqueMsg = 'redo: cannot prove a complete file snapshot range for turn 1 (turn 1 ran bash, whose file changes this store cannot see; those changes (terminal commands included) cannot be restored); the conversation was left unchanged and no file was written'
  assert.match(localizeFailure({ ok: false, code: 'rejected', message: opaqueMsg }, tZh), /bash/u)
  assert.doesNotMatch(localizeFailure({ ok: false, code: 'rejected', message: opaqueMsg }, tZh), /cannot prove/u)
  assert.match(localizeFailure({ ok: false, code: 'rejected', message: opaqueMsg }, tEn), /untracked tool \(bash\)/u)

  assert.equal(
    localizeFailure({ ok: false, code: 'rejected', message: RETRY_NOT_ADMITTED }, tZh),
    zh['error.retryNotAdmitted'],
  )
  assert.equal(
    localizeFailure({ ok: false, code: 'rejected', message: RETRY_NOT_ADMITTED }, tEn),
    en['error.retryNotAdmitted'],
  )

  // Unknown messages pass through untouched so diagnostics are never swallowed.
  assert.equal(
    localizeFailure({ ok: false, code: 'rejected', message: 'EIO: disk controller offline' }, tZh),
    'EIO: disk controller offline',
  )
  assert.equal(localizeFailure({ ok: false, code: 'running' }, tZh), zh['error.running'])
  assert.equal(localizeFailure({ ok: false, code: 'running' }, tEn), en['error.running'])
})
