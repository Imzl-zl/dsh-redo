/**
 * Coverage facts for tests that build a Turn's record by hand.
 *
 * The production writer derives these from real tool executions; a unit test
 * that just wants "a watched Turn whose tools could only write through the
 * store" should not have to restate four booleans at every call site. Anything a
 * test wants to prove *about* coverage passes it explicitly.
 */

import type { TurnCoverage } from '../../src/index-format.ts'

/** A watched Turn in which no tool could hide a write. */
export const OBSERVED: TurnCoverage = {
  observedFromStart: true,
  opaqueTools: [],
  selfRestored: false,
  lateWrites: false,
}

/**
 * Build one coverage value from the observed default.
 * @param facts - the fields this test wants to differ.
 * @returns the coverage.
 */
export function coverage(facts: Partial<TurnCoverage>): TurnCoverage {
  return { ...OBSERVED, ...facts }
}
