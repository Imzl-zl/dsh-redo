/**
 * The evidence field of the session operation state.
 *
 * The panel is not the only reader of this rule: "a late answer describes the
 * confirmation it was asked for, and nothing else" is enforced at the mouth of the
 * store, so it holds no matter which component asks. Testing it through the DOM
 * alone would leave the cancel and replace paths to whatever a re-render happens to
 * do; this pins them directly.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionOperations, type PendingAction } from '../src/client/operations.ts'
import type { IndexEvidence } from '../src/client/index-evidence.ts'

/** One confirmation, as the row captures it. */
function action(overrides: Partial<PendingAction> = {}): PendingAction {
  return {
    kind: 'retract',
    messageId: 'msg-1',
    target: 11,
    text: 'a message',
    images: [],
    laterTurns: 0,
    fileChanges: 'none',
    composerEmpty: true,
    draftRev: 0,
    attachmentIds: [],
    ...overrides,
  }
}

/** Evidence one span may produce. */
function evidence(count: number): IndexEvidence {
  return { state: 'available', candidates: count, integrity: { kind: 'complete' } }
}

test('evidence is published for the confirmation that is open', () => {
  const store = new SessionOperations()
  const pending = action()
  assert.equal(store.open(pending), true)
  store.attachEvidence(pending, evidence(3))
  assert.deepEqual(store.getSnapshot().evidence, evidence(3))
})

test('an answer for a replaced confirmation is dropped', () => {
  const store = new SessionOperations()
  const first = action()
  store.open(first)
  store.cancel()
  const second = action({ target: 12 })
  store.open(second)

  // The first span's query lands after the user moved on.
  store.attachEvidence(first, evidence(9))
  assert.equal(store.getSnapshot().evidence, undefined, 'stale evidence must not describe the new span')
  store.attachEvidence(second, evidence(1))
  assert.equal(store.getSnapshot().evidence?.candidates, 1)
})

test('a cancelled confirmation does not keep its evidence alive', () => {
  const store = new SessionOperations()
  const pending = action()
  store.open(pending)
  store.attachEvidence(pending, evidence(2))
  store.cancel()
  assert.equal(store.getSnapshot().pending, undefined)
  assert.equal(store.getSnapshot().evidence, undefined, 'a closed confirmation leaves no evidence behind')
  // A late answer from the cancelled query must not resurrect anything.
  store.attachEvidence(pending, evidence(2))
  assert.equal(store.getSnapshot().evidence, undefined)
})

test('a new confirmation starts without the previous span\'s evidence', () => {
  const store = new SessionOperations()
  const first = action()
  store.open(first)
  store.attachEvidence(first, evidence(4))
  store.cancel()
  const second = action({ target: 13 })
  store.open(second)
  assert.equal(store.getSnapshot().evidence, undefined, 'the previous span says nothing about this one')
})
