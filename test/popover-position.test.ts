import assert from 'node:assert/strict'
import test from 'node:test'

import { computePopoverPlacement } from '../src/client/popover-position.ts'

test('top-right user-actions trigger right-aligns popover directly underneath', () => {
  const placement = computePopoverPlacement(
    { top: 140, right: 1780, bottom: 168, left: 1752, width: 28, height: 28 },
    { width: 260, height: 84 },
    { width: 1848, height: 1163 },
  )
  assert.deepEqual(placement, {
    top: 174, // 168 + 6
    left: 1520, // 1780 - 260 (right edge aligns with trigger right edge)
    side: 'bottom',
    align: 'end',
  })
})

test('left-side turnTail trigger left-aligns popover directly underneath', () => {
  const placement = computePopoverPlacement(
    { top: 300, right: 180, bottom: 324, left: 120, width: 60, height: 24 },
    { width: 320, height: 96 },
    { width: 1280, height: 800 },
  )
  assert.deepEqual(placement, {
    top: 330, // 324 + 6
    left: 120, // aligns with anchor.left
    side: 'bottom',
    align: 'start',
  })
})

test('flips above trigger when opening below would overflow the bottom edge', () => {
  const placement = computePopoverPlacement(
    { top: 720, right: 1220, bottom: 748, left: 1192, width: 28, height: 28 },
    { width: 300, height: 110 },
    { width: 1280, height: 800 },
  )
  assert.deepEqual(placement, {
    top: 604, // 720 - 6 - 110
    left: 920,
    side: 'top',
    align: 'end',
  })
})

test('flips horizontal alignment when preferred side overflows but opposite side fits', () => {
  // Trigger sits just past center on a narrow viewport: right-aligning would push left < margin,
  // while left-aligning fits inside the viewport.
  const placement = computePopoverPlacement(
    { top: 100, right: 240, bottom: 128, left: 212, width: 28, height: 28 },
    { width: 240, height: 80 },
    { width: 480, height: 700 },
  )
  assert.equal(placement.align, 'start')
  assert.equal(placement.left, 212)
})

test('clamps coordinates inside viewport margins when viewport is narrower than popover offset', () => {
  const placement = computePopoverPlacement(
    { top: 40, right: 350, bottom: 68, left: 322, width: 28, height: 28 },
    { width: 340, height: 100 },
    { width: 360, height: 160 },
  )
  assert.equal(placement.left, 12)
  assert.equal(placement.top, 48) // clamped to maxTop = 160 - 100 - 12 = 48
})

test('chooses whichever vertical side offers more space when neither fits cleanly', () => {
  const placement = computePopoverPlacement(
    { top: 120, right: 900, bottom: 148, left: 872, width: 28, height: 28 },
    { width: 280, height: 150 },
    { width: 1000, height: 200 },
  )
  assert.equal(placement.side, 'top')
  assert.equal(placement.top, 12)
})
