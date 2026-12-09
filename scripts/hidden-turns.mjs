/**
 * Replay one real session log through the hidden-Turn rule.
 *
 * usage: node scripts/hidden-turns.mjs <session.v4.jsonl.zstd>
 */
import { readSession } from './read-session.mjs'
import { deriveHiddenTurns } from '../src/client/intervals.ts'

const file = process.argv[2]
if (file === undefined) throw new Error('usage: node scripts/hidden-turns.mjs <session.v4.jsonl.zstd>')

const { header, events } = readSession(file)
const hidden = deriveHiddenTurns(events)

const turns = []
for (const event of events) {
  if (event.type === 'turn/start') turns.push(event.data.turn)
}
console.log(`session ${header.id}: ${events.length} events, ${turns.length} turns`)
console.log(`turns that leave the screen: [${hidden.join(', ')}]`)
console.log(`turns that stay: [${turns.filter(turn => !hidden.includes(turn)).join(', ')}]`)
