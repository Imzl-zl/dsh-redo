#!/usr/bin/env node
/**
 * Inspect and (only when it is provably safe) remove a snapshot store's writer
 * lock.
 *
 * This is repository tooling, not a DSH command: nothing here can be reached
 * from a chat session, and nothing here guesses. A lock left behind by a crashed
 * Host is invisible to the normal plugin path on purpose — the plugin never
 * reclaims a lock by age, because "old" is not "dead" and a pid can be reused.
 * A human runs this script, reads the owner it prints, checks that the process
 * is gone, and only then removes the lock.
 *
 * Usage:
 *   node scripts/store-writer.mjs status [--root <store root>]
 *   node scripts/store-writer.mjs unlock --token <token> [--root <store root>] [--yes]
 *
 * `--root` defaults to `<DSH_HOME or ~/.dsh>/redo/snapshots`, and the resolved
 * path is always printed so it can be checked before anything is removed.
 *
 * @module dsh-redo/scripts/store-writer
 */

import { createInterface } from 'node:readline/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  inspectWriterLock, processAlive, unlockVerdict, unlockWriterLock, writerLockPath,
} from '../src/writer-lock.ts'

/**
 * Read one `--flag value` pair.
 * @param {readonly string[]} args - argv without the verb.
 * @param {string} flag - the flag name, with its dashes.
 * @returns {string | undefined} the value, when present.
 */
function flag(args, flag) {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  return args[index + 1]
}

/**
 * Resolve the store root this invocation acts on.
 * @param {readonly string[]} args - argv without the verb.
 * @returns {string} the absolute store root.
 */
function storeRoot(args) {
  const explicit = flag(args, '--root')
  if (explicit !== undefined) return explicit
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'redo', 'snapshots')
}

/** Print one store's lock and what can be proven about its owner. */
function status(config) {
  const path = writerLockPath(config)
  const owner = inspectWriterLock(config)
  process.stdout.write(`store:  ${config.root}\nlock:   ${path}\n`)
  if (owner === null) {
    process.stdout.write('state:  free (no lock file)\n')
    return
  }
  if (owner === 'unreadable') {
    process.stdout.write('state:  unreadable (the file exists but is not this store\'s lock format)\n')
    process.stdout.write('action: none — inspect the file yourself; this script will not remove it\n')
    return
  }
  process.stdout.write(`state:  held\n`)
  process.stdout.write(`token:  ${owner.token}\n`)
  process.stdout.write(`pid:    ${owner.pid}\n`)
  process.stdout.write(`host:   ${owner.host}\n`)
  process.stdout.write(`since:  ${owner.startedAt}\n`)
  if (owner.host === undefined) return
  return owner
}

/** Remove the lock, after proving the owner is gone and asking a human. */
async function unlock(config, args) {
  const token = flag(args, '--token')
  if (token === undefined) {
    process.stderr.write('store-writer: unlock needs --token <token> (run `status` and copy it)\n')
    return 2
  }
  const verdict = unlockVerdict(config, token, processAlive)
  const path = verdict.path
  if (verdict.kind === 'free') {
    process.stdout.write(`store:  ${config.root}\nlock:   ${path}\nstate:  free — nothing to unlock\n`)
    return 0
  }
  if (verdict.kind === 'unreadable') {
    process.stderr.write(`store-writer: ${path} is unreadable; refusing to remove a file this script cannot parse\n`)
    return 1
  }
  if (verdict.kind === 'refused') {
    process.stderr.write(`store-writer: refused — ${verdict.reason}\nlock:   ${path}\n`)
    if (verdict.owner !== undefined) {
      process.stderr.write(`owner:  pid ${verdict.owner.pid} on ${verdict.owner.host} since ${verdict.owner.startedAt}\n`)
      process.stderr.write(`token:  ${verdict.owner.token}\n`)
    }
    return 1
  }
  process.stdout.write(`store:  ${config.root}\nlock:   ${path}\ntoken:  ${verdict.owner.token}\n`)
  process.stdout.write(`owner:  pid ${verdict.owner.pid} on ${verdict.owner.host} since ${verdict.owner.startedAt}\n`)
  process.stdout.write('check:  that process is gone before continuing (this script checked the pid on this host)\n')
  if (!args.includes('--yes')) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    const answer = await prompt.question('remove this lock? [y/N] ')
    prompt.close()
    if (answer.trim().toLowerCase() !== 'y') {
      process.stdout.write('kept the lock.\n')
      return 1
    }
  }
  const removed = unlockWriterLock(config, verdict.owner.token, processAlive)
  if (removed.kind !== 'removable') {
    process.stderr.write(`store-writer: the lock changed while confirming — ${removed.kind}\n`)
    return 1
  }
  process.stdout.write(`removed: ${path}\n`)
  return 0
}

const argv = process.argv.slice(2)
const verb = argv[0]
const config = { root: storeRoot(argv), maxBytes: 64 * 1024 * 1024 }

if (verb === 'status') {
  status(config)
  process.exitCode = 0
} else if (verb === 'unlock') {
  process.exitCode = await unlock(config, argv)
} else {
  process.stderr.write('usage: node scripts/store-writer.mjs status|unlock [--root <path>] [--token <token>] [--yes]\n')
  process.exitCode = 2
}
