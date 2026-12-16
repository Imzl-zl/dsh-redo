/**
 * Pure viewport geometry for the anchored confirmation popover.
 *
 * Kept DOM-free so placement rules (right-aligned under right-side user bubbles,
 * left-aligned under left-side Turn tails, vertical flip near the bottom edge,
 * and viewport clamping on narrow screens) are verified deterministically.
 *
 * @module dsh-redo/client/popover-position
 */

/** Bounding rectangle of the clicked trigger button in viewport coordinates. */
export interface AnchorRect {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
  readonly width: number
  readonly height: number
}

/** Measured dimensions of the floating confirmation card. */
export interface PopoverSize {
  readonly width: number
  readonly height: number
}

/** Current browser viewport dimensions. */
export interface ViewportSize {
  readonly width: number
  readonly height: number
}

/** Spacing options for {@link computePopoverPlacement}. */
export interface PopoverOptions {
  /** Vertical gap between trigger button and popover card (px). */
  readonly gap?: number
  /** Minimum clearance from every viewport edge (px). */
  readonly margin?: number
}

/** Computed fixed-position coordinates and chosen orientation. */
export interface PopoverPlacement {
  readonly top: number
  readonly left: number
  readonly side: 'bottom' | 'top'
  readonly align: 'end' | 'start'
}

const DEFAULT_GAP = 6
const DEFAULT_MARGIN = 12

/** Clamp `value` into `[min, max]`, preferring `min` when the surface is wider than the viewport. */
function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * Place a confirmation popover next to the button that opened it.
 *
 * - Horizontal: triggers on the right half of the viewport (user message
 *   `user-actions`) right-align to `anchor.right` so the rightmost confirm
 *   button sits directly beneath the pointer; triggers on the left half
 *   (`turnTail`) left-align to `anchor.left`. Flips when the opposite alignment
 *   fits cleanly inside the viewport, then clamps within `margin`.
 * - Vertical: prefers below `anchor.bottom + gap`; flips above
 *   `anchor.top - gap - height` when below overflows and above fits (or offers
 *   strictly more room), then clamps within `margin`.
 */
export function computePopoverPlacement(
  anchor: AnchorRect,
  size: PopoverSize,
  viewport: ViewportSize,
  options: PopoverOptions = {},
): PopoverPlacement {
  const gap = options.gap ?? DEFAULT_GAP
  const margin = options.margin ?? DEFAULT_MARGIN
  const centerX = anchor.left + anchor.width / 2
  const preferEnd = centerX >= viewport.width / 2

  const endLeft = anchor.right - size.width
  const startLeft = anchor.left
  const maxLeft = viewport.width - size.width - margin

  let align: 'end' | 'start'
  let rawLeft: number
  if (preferEnd) {
    const endFits = endLeft >= margin && endLeft <= maxLeft
    const startFits = startLeft >= margin && startLeft <= maxLeft
    if (!endFits && startFits) {
      align = 'start'
      rawLeft = startLeft
    } else {
      align = 'end'
      rawLeft = endLeft
    }
  } else {
    const startFits = startLeft >= margin && startLeft <= maxLeft
    const endFits = endLeft >= margin && endLeft <= maxLeft
    if (!startFits && endFits) {
      align = 'end'
      rawLeft = endLeft
    } else {
      align = 'start'
      rawLeft = startLeft
    }
  }
  const left = Math.round(clamp(rawLeft, margin, maxLeft))

  const belowTop = anchor.bottom + gap
  const aboveTop = anchor.top - gap - size.height
  const maxTop = viewport.height - size.height - margin
  const belowFits = belowTop + size.height <= viewport.height - margin
  const aboveFits = aboveTop >= margin

  let side: 'bottom' | 'top'
  let rawTop: number
  if (belowFits) {
    side = 'bottom'
    rawTop = belowTop
  } else if (aboveFits) {
    side = 'top'
    rawTop = aboveTop
  } else {
    const spaceBelow = viewport.height - margin - (anchor.bottom + gap)
    const spaceAbove = anchor.top - gap - margin
    if (spaceAbove > spaceBelow) {
      side = 'top'
      rawTop = aboveTop
    } else {
      side = 'bottom'
      rawTop = belowTop
    }
  }
  const top = Math.round(clamp(rawTop, margin, maxTop))

  return { top, left, side, align }
}
