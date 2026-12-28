/**
 * Test helper: what a path holds right now, as the Host's post-write capture
 * would record it. Derived from the bytes on disk, never from the store.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import type { AfterSide } from '../../src/index-format.ts'

/**
 * Compute the proven post-state of one path.
 * @param path - absolute path to read.
 * @returns a content digest, or absence.
 */
export async function afterOf(path: string): Promise<AfterSide> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error: unknown) {
    if ((error as { readonly code?: string }).code === 'ENOENT') return { kind: 'absent' }
    throw error
  }
  return {
    kind: 'file',
    digest: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
    binary: bytes.includes(0),
  }
}
