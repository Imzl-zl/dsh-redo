/**
 * Net for "which command cards a retraction takes off the screen".
 *
 * Two failures matter here, and they pull in opposite directions:
 *
 * - **Leaving a card behind.** A successful retraction still shows its `/redo`
 *   card if the rule misses it, which reads as "the command did nothing".
 * - **Hiding a card that reported something.** A refused `/redo` writes a card
 *   and rewrites nothing; hiding it would erase the only trace that the click
 *   landed, and the refusal text is the only explanation the user gets.
 *
 * The file restore is the tricky case: it never writes to the log, so nothing
 * shadows its target, and a rule keyed only on "was the target retracted" leaves
 * the card up forever — with the handler's raw text as the visible message. The
 * row reports that outcome inline, so the card is noise.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { commandCardKey, hideCommandCard, type CommandCardLike } from '../src/client/command-cards.ts'

/** One `/redo` card as the Chat target publishes it. */
function card(args: string, name = 'redo', kind = 'command'): CommandCardLike {
  return { kind, data: { name, args, commandId: 'abc' } }
}

/** A shadow predicate that reports `seqs` as removed. */
function shadowed(...seqs: number[]): (seq: number) => boolean {
  const set = new Set(seqs)
  return seq => set.has(seq)
}

test('a retraction that landed takes its own card off the screen', () => {
  assert.equal(hideCommandCard(card('42'), shadowed(42)), commandCardKey('abc'))
})

test('a card whose target was never retracted stays: the click was cancelled', () => {
  assert.equal(hideCommandCard(card('42'), shadowed()), undefined)
})

test('the file restore hides its card even though nothing was retracted', () => {
  // `restore` writes no log event, so no interval can shadow its target.
  assert.equal(hideCommandCard(card('42 restore'), shadowed()), commandCardKey('abc'))
})

test('the combined retraction-and-restore hides its card once the retraction landed', () => {
  // `42 files` retracts the conversation and restores the files in one command,
  // so its card is meaningful only when the target really left the context.
  assert.equal(hideCommandCard(card('42 files'), shadowed(42)), commandCardKey('abc'))
  assert.equal(hideCommandCard(card('42 files'), shadowed()), undefined, 'a refused retraction leaves its card')
})

test('cards from other commands and other node kinds are never touched', () => {
  assert.equal(hideCommandCard(card('42', 'compact'), shadowed(42)), undefined)
  assert.equal(hideCommandCard(card('42', 'redo', 'user'), shadowed(42)), undefined)
})

test('a malformed or missing target is left alone rather than guessed', () => {
  // `/redo off` no longer exists, but a card from an older session can still be
  // in the log, and it must not be read as a target either.
  for (const args of ['', '   ', 'abc', '0x10', '1e3', 'restore']) {
    assert.equal(hideCommandCard(card(args), shadowed(0, 16, 1000)), undefined, `args ${JSON.stringify(args)}`)
  }
})

test('a card without a command id cannot be addressed, so it is skipped', () => {
  assert.equal(hideCommandCard({ kind: 'command', data: { name: 'redo', args: '42' } }, shadowed(42)), undefined)
})

test('the key matches the suffix the Chat flow renders', () => {
  // The flow builds `data-chat-node-key="command<id>"`; the caller hides by that
  // suffix, so the shape is the contract.
  assert.equal(commandCardKey('xyz'), 'commandxyz')
})
