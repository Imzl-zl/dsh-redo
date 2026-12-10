/** Real-file capture allocation and concurrent-change regressions. */

import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { capturePath, readCopy } from '../src/snapshot.ts'

for (const maxBytes of [2 * 1024 * 1024, 64 * 1024 * 1024]) {
  test(`small real files allocate by size with a ${maxBytes}-byte cap`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-redo-allocation-'))
    try {
      const sizes = [0, 1, 16, 128, 1024, 4096]
      const paths = sizes.map(size => join(root, `${size}.bin`))
      for (const [index, path] of paths.entries()) await writeFile(path, Buffer.alloc(sizes[index]!, 7))
      const allocations: number[] = []
      const allocUnsafe = Buffer.allocUnsafe
      const spy = t.mock.method(Buffer, 'allocUnsafe', (size: number) => {
        allocations.push(size)
        return allocUnsafe(size)
      })
      const config = { root: join(root, 'store'), maxBytes }
      const outcomes = []
      try {
        for (const path of paths) outcomes.push(await capturePath(path, config))
      } finally {
        spy.mock.restore()
      }
      const allocated = allocations.reduce((sum, size) => sum + size, 0)
      const contentBytes = sizes.reduce((sum, size) => sum + size, 0)
      t.diagnostic(`content=${contentBytes}; captures=${sizes.length}; allocated=${allocated}; allocations=${allocations.join(',')}`)
      assert.ok(allocated <= contentBytes + sizes.length, 'small captures must not allocate the configured cap')
      for (const [index, outcome] of outcomes.entries()) {
        assert.ok(outcome.ok && outcome.side.kind === 'file')
        assert.equal(outcome.side.size, sizes[index])
        assert.deepEqual(await readCopy(outcome.side, config), Buffer.alloc(sizes[index]!, 7))
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

const changes = [
  { name: 'empty file grows after stat', initial: Buffer.alloc(0), afterStat: Buffer.from([1, 0, 3, 4, 5, 6]) },
  { name: 'file grows during partial reads', initial: Buffer.from('ab'), afterRead: Buffer.from('abcdefgh') },
  { name: 'growth after stat exceeds the cap', initial: Buffer.from('ab'), afterStat: Buffer.from('abcdefghi') },
  { name: 'growth during reads exceeds the cap', initial: Buffer.from('ab'), afterRead: Buffer.from('abcdefghi') },
  { name: 'oversized file shrinks after stat', initial: Buffer.from('abcdefghijkl'), afterStat: Buffer.from('abc') },
  { name: 'file shrinks during partial reads', initial: Buffer.from('abcdefgh'), afterRead: Buffer.from('abc') },
  { name: 'empty file reaches EOF', initial: Buffer.alloc(0) },
  { name: 'exact cap is captured', initial: Buffer.from('abcdefgh') },
  { name: 'cap plus one is refused', initial: Buffer.from('abcdefghi') },
]

for (const change of changes) {
  test(`real handle: ${change.name}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-redo-change-'))
    try {
      const path = join(root, 'file.bin')
      await writeFile(path, change.initial)
      const sample = await open(path, 'r')
      const prototype = Object.getPrototypeOf(sample)
      await sample.close()
      const stat = prototype.stat
      const read = prototype.read
      let readBytes = 0
      let reads = 0
      let eof = false
      let closes = 0
      t.mock.method(prototype, 'stat', async function (this: FileHandle) {
        const close = this.close
        t.mock.method(this, 'close', async function (this: FileHandle) {
          closes++
          return await close.call(this)
        })
        const result = await stat.call(this)
        if (change.afterStat) await writeFile(path, change.afterStat)
        return result
      })
      t.mock.method(prototype, 'read', async function (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) {
        // Short real reads force growth and truncation to occur between reads.
        const result = await read.call(this, buffer, offset, Math.min(length, 2), position)
        readBytes += result.bytesRead
        eof ||= result.bytesRead === 0
        if (reads++ === 0 && change.afterRead) await writeFile(path, change.afterRead)
        return result
      })
      const config = { root: join(root, 'store'), maxBytes: 8 }
      const outcome = await capturePath(path, config)
      t.mock.restoreAll()
      const expected = change.afterRead ?? change.afterStat ?? change.initial
      assert.equal(closes, 1)
      assert.ok(readBytes <= config.maxBytes + 1)
      if (expected.length > config.maxBytes) {
        assert.deepEqual(outcome, { ok: false, reason: 'large' })
        assert.equal(readBytes, config.maxBytes + 1, 'refusal requires the actual extra byte')
      } else {
        assert.ok(outcome.ok && outcome.side.kind === 'file')
        assert.equal(eof, true, 'a size hint never substitutes for EOF')
        assert.equal(outcome.side.size, expected.length)
        assert.equal(outcome.side.binary, expected.includes(0))
        assert.deepEqual(await readCopy(outcome.side, config), expected)
      }
      assert.deepEqual(await readFile(path), expected, 'capture never truncates the source')
    } finally {
      t.mock.restoreAll()
      await rm(root, { recursive: true, force: true })
    }
  })
}

for (const stage of ['stat', 'read']) {
  test(`real handle closes and propagates ${stage} failure`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-redo-fault-'))
    try {
      const path = join(root, 'file.txt')
      await writeFile(path, 'original')
      const sample = await open(path, 'r')
      const prototype = Object.getPrototypeOf(sample)
      await sample.close()
      const failure = Object.assign(new Error('injected filesystem failure'), { code: 'EIO' })
      let closes = 0
      const stat = prototype.stat
      t.mock.method(prototype, 'stat', async function (this: FileHandle) {
        const close = this.close
        t.mock.method(this, 'close', async function (this: FileHandle) {
          closes++
          return await close.call(this)
        })
        if (stage === 'stat') throw failure
        return await stat.call(this)
      })
      if (stage === 'read') t.mock.method(prototype, 'read', async function () { throw failure })
      await assert.rejects(capturePath(path, { root: join(root, 'store'), maxBytes: 8 }), error => error === failure)
      assert.equal(closes, 1)
      t.mock.restoreAll()
      assert.equal(await readFile(path, 'utf8'), 'original')
    } finally {
      t.mock.restoreAll()
      await rm(root, { recursive: true, force: true })
    }
  })
}
