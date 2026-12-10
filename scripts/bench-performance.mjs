/** Offline comparison of the actual Git baseline and working-tree modules. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ref = process.argv[2] ?? 'HEAD'
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).trimEnd()
const baseline = git('rev-parse', `${ref}^{commit}`)
const require = createRequire(import.meta.url)
const sources = new Map()

async function load(entry, revision) {
  const bundle = await build({
    entryPoints: [join(root, entry)], bundle: true, write: false,
    platform: 'node', format: 'cjs', packages: 'external',
    plugins: revision === undefined ? [] : [{
      name: 'git-baseline',
      setup(builder) {
        builder.onLoad({ filter: /\.ts$/ }, args => {
          const path = relative(root, args.path).replaceAll('\\', '/')
          if (!path.startsWith('src/')) return undefined
          if (!sources.has(path)) sources.set(path, git('show', `${revision}:${path}`))
          return { contents: sources.get(path), loader: 'ts', resolveDir: dirname(args.path) }
        })
      },
    }],
  })
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require, Buffer })
  return module.exports
}

const oldIntervals = await load('src/client/intervals.ts', baseline)
const newIntervals = await load('src/client/intervals.ts')
const oldSnapshot = await load('src/snapshot.ts', baseline)
const newSnapshot = await load('src/snapshot.ts')
const median = values => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]

function queryBenchmark(api, events, queries) {
  const start = performance.now()
  const intervals = api.deriveIntervals(events)
  const prepareMs = performance.now() - start
  const run = () => {
    let hits = 0
    for (const seq of queries) hits += Number(api.covers(intervals, seq))
    return hits
  }
  const hits = run() // warm up, outside the measured samples
  const samples = []
  for (let sample = 0; sample < 5; sample += 1) {
    const began = performance.now()
    assert.equal(run(), hits)
    samples.push(performance.now() - began)
  }
  return { prepareMs, queryMedianMs: median(samples), hits }
}

const coverage = []
for (const markerCount of [1024, 10_000]) {
  const events = Array.from({ length: markerCount }, (_, index) => ({
    type: 'system/message', seq: markerCount * 4 + index,
    surfaceOp: { op: 'replace', startSeq: index * 4, endSeq: index * 4 + 1 },
    data: { message: { content: [] } },
  })).reverse()
  const queries = Array.from({ length: 2000 }, (_, index) => (index * 7919) % (markerCount * 4))
  const expected = queries.filter(seq => seq % 4 <= 1).length
  const before = queryBenchmark(oldIntervals, events, queries)
  const after = queryBenchmark(newIntervals, events, queries)
  assert.equal(before.hits, expected)
  assert.equal(after.hits, expected)
  coverage.push({ markerCount, queryCount: queries.length, before, after, querySpeedup: before.queryMedianMs / after.queryMedianMs })
}

const temporary = await mkdtemp(join(tmpdir(), 'dsh-redo-benchmark-'))
let captures
try {
  const sizes = [0, 1, 16, 128, 1024, 4096]
  const paths = sizes.map(size => join(temporary, `${size}.bin`))
  for (const [index, path] of paths.entries()) await writeFile(path, Buffer.alloc(sizes[index], 7))
  const capture = async (api, name) => {
    const allocations = []
    const saved = Buffer.allocUnsafe
    Buffer.allocUnsafe = size => { allocations.push(size); return saved(size) }
    const results = []
    const config = { root: join(temporary, name), maxBytes: 2 * 1024 * 1024 }
    try {
      for (const path of paths) results.push(await api.capturePath(path, config))
    } finally {
      Buffer.allocUnsafe = saved
    }
    for (const [index, result] of results.entries()) {
      assert.ok(result.ok && result.side.kind === 'file')
      assert.deepEqual(await api.readCopy(result.side, config), await readFile(paths[index]))
    }
    return { allocatedBytes: allocations.reduce((sum, size) => sum + size, 0), allocations, results }
  }
  const before = await capture(oldSnapshot, 'before')
  const after = await capture(newSnapshot, 'after')
  assert.equal(JSON.stringify(before.results), JSON.stringify(after.results))
  captures = { sizes, maxBytes: 2 * 1024 * 1024, before, after, allocationReduction: before.allocatedBytes / after.allocatedBytes }
} finally {
  assert.equal(dirname(resolve(temporary)), resolve(tmpdir()))
  assert.ok(basename(temporary).startsWith('dsh-redo-benchmark-'))
  console.error(`Remove verified temporary benchmark directory: ${temporary}`)
  await rm(temporary, { recursive: true, force: true })
}
console.log(JSON.stringify({ baseline, coverage, captures }, null, 2))
