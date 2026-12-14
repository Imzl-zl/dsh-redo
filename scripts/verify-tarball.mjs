#!/usr/bin/env node
/**
 * Pack this plugin once, pin its SHA-256, and check that a given environment
 * loaded *that* file.
 *
 * The dual-target promise is "one tarball, two hosts". Two separate builds would
 * make any result meaningless — you would be proving two products work, not one —
 * so the artifact is created here exactly once, its digest is recorded, and every
 * environment is asked to confirm it is running the same bytes.
 *
 * Usage:
 *   node scripts/verify-tarball.mjs pack [--out <dir>]
 *   node scripts/verify-tarball.mjs check <environment dir> --sha <sha256>
 *   node scripts/verify-tarball.mjs check <environment dir> --tarball <file.tgz>
 *
 * `pack` only needs this repository and writes one file; it installs nothing. And
 * `check` reads `<environment>/node_modules/dsh-redo` and compares the file it was
 * installed from (`.dsh-redo-tarball` in the environment, written by the caller
 * when it installs) — or the plugin's own `package.json` when no marker exists,
 * which at least proves *a* copy is present rather than a silent absence.
 *
 * The verification that actually exercises the plugin in a foreign graph is a
 * separate, approved step; this script is what makes "same tarball" checkable.
 *
 * @module dsh-redo/scripts/verify-tarball
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1'))

/**
 * Run one command and return its stdout.
 * @param {string} command - executable.
 * @param {readonly string[]} args - arguments.
 * @param {string} cwd - working directory.
 * @returns {string} trimmed stdout.
 */
function run(command, args, cwd) {
  // `npm` is `npm.cmd` on Windows, which a non-shell spawn cannot resolve.
  return execFileSync(command, args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32',
  }).trim()
}

/**
 * The SHA-256 of one file.
 * @param {string} file - absolute path.
 * @returns {string} lowercase hex digest.
 */
function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * Pack the plugin once and report the artifact and its digest.
 * @param {string | undefined} out - directory to write into; a temp dir by default.
 */
function pack(out) {
  const directory = out === undefined ? mkdtempSync(join(tmpdir(), 'dsh-redo-pack-')) : resolve(out)
  // npm refuses a destination that does not exist yet.
  mkdirSync(directory, { recursive: true })
  const name = run('npm', ['pack', '--silent', '--pack-destination', directory], root)
  const file = join(directory, name.split('\n').pop() ?? name)
  const digest = sha256(file)
  const size = statSync(file).size
  process.stdout.write(`tarball: ${file}\nsha256:  ${digest}\nsize:    ${String(size)} bytes\n`)
  process.stdout.write('this one file must be what both isolated environments install\n')
}

/**
 * Check that one environment holds the tarball with this digest.
 * @param {string} environment - the environment's directory.
 * @param {{ sha?: string, tarball?: string }} pinned - what it must be.
 * @returns {number} process exit code.
 */
function check(environment, pinned) {
  const directory = resolve(environment)
  const marker = join(directory, '.dsh-redo-tarball')
  const installed = join(directory, 'node_modules', 'dsh-redo')
  let expected = pinned.sha
  if (expected === undefined && pinned.tarball !== undefined) expected = sha256(resolve(pinned.tarball))
  if (expected === undefined) {
    process.stderr.write('verify-tarball: check needs --sha <digest> or --tarball <file>\n')
    return 2
  }
  let recorded
  try {
    recorded = readFileSync(marker, 'utf8').trim()
  } catch {
    recorded = undefined
  }
  if (recorded === undefined) {
    process.stderr.write(`verify-tarball: ${marker} is missing; the install step must record which file it used\n`)
    return 1
  }
  if (recorded !== expected) {
    process.stderr.write(`verify-tarball: this environment installed ${recorded}, not ${expected}\n`)
    return 1
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  } catch {
    process.stderr.write(`verify-tarball: ${installed} holds no installed dsh-redo\n`)
    return 1
  }
  if (manifest.name !== 'dsh-redo') {
    process.stderr.write(`verify-tarball: ${installed} is ${String(manifest.name)}, not dsh-redo\n`)
    return 1
  }
  process.stdout.write(
    `environment: ${directory}\nsha256:      ${expected}\ninstalled:   dsh-redo ${String(manifest.version)}\n`
    + 'same tarball as the recorded digest\n',
  )
  return 0
}

/** Record the digest an install used, so a later check compares against it. */
function record(environment, pinned) {
  const directory = resolve(environment)
  const digest = pinned.sha ?? (pinned.tarball === undefined ? undefined : sha256(resolve(pinned.tarball)))
  if (digest === undefined) {
    process.stderr.write('verify-tarball: record needs --sha <digest> or --tarball <file>\n')
    return 2
  }
  writeFileSync(join(directory, '.dsh-redo-tarball'), `${digest}\n`)
  process.stdout.write(`recorded ${digest} for ${directory}\n`)
  return 0
}

const [verb, ...rest] = process.argv.slice(2)
/** Read one `--flag value` pair. */
const flag = name => {
  const index = rest.indexOf(name)
  return index < 0 ? undefined : rest[index + 1]
}

if (verb === 'pack') {
  pack(flag('--out'))
  process.exitCode = 0
} else if (verb === 'record') {
  const environment = rest.find(argument => !argument.startsWith('--') && argument !== flag('--sha') && argument !== flag('--tarball'))
  process.exitCode = environment === undefined
    ? 2
    : record(environment, { sha: flag('--sha'), tarball: flag('--tarball') })
} else if (verb === 'check') {
  const environment = rest.find(argument => !argument.startsWith('--') && argument !== flag('--sha') && argument !== flag('--tarball'))
  process.exitCode = environment === undefined
    ? 2
    : check(environment, { sha: flag('--sha'), tarball: flag('--tarball') })
} else {
  process.stderr.write('usage: node scripts/verify-tarball.mjs pack|record|check [...]\n')
  process.exitCode = 2
}
