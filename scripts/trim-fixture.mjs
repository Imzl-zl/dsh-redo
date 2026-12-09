/**
 * Trim a real session log into a test fixture.
 *
 * The regression this fixture feeds is about a real conversation, but the only
 * thing the derivation reads is the event **shape**: turn boundaries, surface
 * markers, whether a `system/message` replacement was empty, and the cancel
 * cause of a `turn/end`. Nothing a message carried — prompt text, answer,
 * reasoning, tool payload, request header — is visible to it, and keeping all of
 * it made the file 2.4 MB for 256 events.
 *
 * So every event is projected onto the fields `deriveHiddenTurns`,
 * `deriveIntervals` and `countLaterTurns` read, and onto nothing else. Feed it
 * either a session log or an already-trimmed fixture, which is how the
 * projection can be re-applied without the original log at hand.
 *
 * usage: node scripts/trim-fixture.mjs <session.v4.jsonl.zstd|fixture.json> <fromSeq> <toSeq> <out.json>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { readSession } from './read-session.mjs'

const [file, from, to, out] = process.argv.slice(2)
if (file === undefined || from === undefined || to === undefined || out === undefined) {
  throw new Error('usage: node scripts/trim-fixture.mjs <session|fixture.json> <fromSeq> <toSeq> <out.json>')
}

/**
 * The payload fields each event type contributes to the derivations.
 *
 * A type that is missing here contributes only its own `turn`, which is all a
 * row needs to be placed: the derivation resolves a row's Turn from its payload
 * first and only then from the open boundary, exactly like the Host.
 */
const STRUCTURE = {
  'turn/start': data => ({ turn: data.turn }),
  'turn/end': data => ({ turn: data.turn, reason: data.reason }),
  // The replacement's emptiness is this plugin's own signature in the log, so
  // the content array keeps its length and its block types: empty for a rewind,
  // non-empty for a harness replacement, which must not be mistaken for one.
  // The blocks' payload is not part of any of those decisions.
  'system/message': data => ({
    turn: data.turn,
    step: data.step,
    ...data.message === undefined
      ? {}
      : { message: { content: (data.message.content ?? []).map(block => ({ type: block.type })) } },
  }),
}

/**
 * Project one event onto the structure the client derivation reads.
 * @param event - one decoded event.
 * @returns the event with its payload reduced, or with no payload at all.
 */
function project(event) {
  const shape = STRUCTURE[event.type]
  const data = shape !== undefined
    ? shape(event.data ?? {})
    : event.data?.turn === undefined ? undefined : { turn: event.data.turn }
  return {
    type: event.type,
    seq: event.seq,
    ...event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp },
    ...data === undefined ? {} : { data },
  }
}

const events = file.endsWith('.json')
  ? JSON.parse(readFileSync(file, 'utf8')).events
  : readSession(file).events
const rows = events
  .filter(event => event.seq >= Number(from) && event.seq <= Number(to))
  .map(project)

writeFileSync(out, `${JSON.stringify({ events: rows }, null, 2)}\n`, 'utf8')
console.log(`${out}: ${rows.length} events, seq ${from}..${to}`)
