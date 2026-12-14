/**
 * Check the two faces stay out of tree.
 *
 * The package ships `lib/index.js` and `lib/client.js` into a host it does not
 * depend on at runtime:
 *
 * - the **host half** keeps every `@deepseek-ai/*` import as an import, so the
 *   running installation supplies its own copy. A bundled host package would
 *   silently fork the host's singletons;
 * - the **browser half** must take React from the shell's frozen module table,
 *   never inline it: two Reacts in one page break hooks in ways that look like
 *   plugin bugs.
 *
 * Both were checked by hand before; a hand check does not survive a dependency
 * bump or an esbuild default changing. This script is the mechanical gate, and
 * CI runs it after the build.
 *
 * usage: node scripts/check-build.mjs
 */

import { readFileSync } from 'node:fs'

/** Read one build product, failing loudly rather than checking an empty string. */
function read(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  if (text.length < 1000) throw new Error(`${file} looks empty (${String(text.length)} bytes); did the build run?`)
  return text
}

const failures = []

const host = read('lib/index.js')
const hostImport = /(?:from\s*|import\s*\(\s*|require\(\s*)['"]@deepseek-ai\//u
if (hostImport.test(host)) {
  failures.push('lib/index.js bundles or requires an @deepseek-ai/* package; the host must supply its own')
}

const client = read('lib/client.js')
// The loader handoff is the only thing that may pull React in.
if (!/require\(\s*['"]react(?:-dom|-dom\/client|\/jsx-runtime)?['"]\s*\)/u.test(client)) {
  failures.push('lib/client.js never requires React from the shell module table')
}
// Markers that only appear when React itself was bundled.
for (const marker of ['__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED', 'react-stack-bottom-frame']) {
  if (client.includes(marker)) {
    failures.push(`lib/client.js inlined React (found ${marker}); React must stay external`)
  }
}
if (/(?:from\s*|require\(\s*)['"]@deepseek-ai\//u.test(client)) {
  failures.push('lib/client.js requires an @deepseek-ai/* package the shell does not provide')
}

// The two halves carry the C2 contract, and a build that silently dropped either
// end would still look healthy: the row simply would not be published, or the page
// would never look for it. Both strings are load-bearing, so both are checked.
for (const marker of ['webserver/index-inject', '__DSH_REDO_BOOT__']) {
  if (!host.includes(marker)) {
    failures.push(`lib/index.js does not mention ${marker}; the startup row would never be published`)
  }
}
if (!client.includes('__DSH_REDO_BOOT__')) {
  failures.push('lib/client.js does not read __DSH_REDO_BOOT__; snapshot evidence would always be unknown')
}

// The browser half must stay browser-safe. A `node:` import reaching the client
// graph is a build error (esbuild resolves it for node only), and it reached the
// graph once through a module both halves share — so the check names the failure
// instead of leaving it to whichever platform builds next.
for (const match of client.matchAll(/['"]node:([a-z]+)['"]/gu)) {
  failures.push(`lib/client.js imports node:${String(match[1])}; the browser half must not reach for host modules`)
}
if (client.includes('require("node:') || client.includes("require('node:")) {
  failures.push('lib/client.js requires a node: builtin at runtime')
}

if (failures.length > 0) {
  console.error('build left the out-of-tree contract:')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log('build stays out of tree: no host runtime imports, React supplied by the shell, C2 halves wired')
