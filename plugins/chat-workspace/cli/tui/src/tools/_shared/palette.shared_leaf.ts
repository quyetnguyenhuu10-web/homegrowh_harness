// @shared-leaf-reason: Independent Shell and Terminal renderers must apply the
// same stateless ANSI contrast calculation to preserve readable output.
// @shared-leaf-alternatives: Duplicating the calculation would cause visual
// drift; Public UI orchestration cannot own per-fragment synchronous colors.
import { RGBA } from "@opentui/core"

// Keep Shell output subordinate to the reply: preserve the ANSI hue, but pull
// its intensity towards the existing muted tool-text color.
const FOREGROUND_NEUTRAL_BLEND = 0.72
const BACKGROUND_SURFACE_BLEND = 0.80
const MIN_TEXT_CONTRAST = 4.5

function blend(source: RGBA, target: RGBA, amount: number): RGBA {
  const a = source.toInts()
  const b = target.toInts()
  return RGBA.fromInts(
    Math.round(a[0] * (1 - amount) + b[0] * amount),
    Math.round(a[1] * (1 - amount) + b[1] * amount),
    Math.round(a[2] * (1 - amount) + b[2] * amount),
  )
}

function relativeLuminance(color: RGBA): number {
  const rgb = color.toInts().slice(0, 3).map((component) => {
    const normalized = component / 255
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
  })
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
}

export function contrastRatio(foreground: RGBA, background: RGBA): number {
  const fg = relativeLuminance(foreground)
  const bg = relativeLuminance(background)
  return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)
}

/**
 * Presentation-only color transform. The ANSI source and parsed styles stay
 * unchanged; output is rendered with gentler RGB colors and legible contrast.
 */
export function softenAnsiStyle(
  foreground: RGBA,
  background: RGBA | undefined,
  defaultForeground: RGBA,
  surface: RGBA,
): { fg: RGBA; bg?: RGBA } {
  const mutedBackground = background ? blend(background, surface, BACKGROUND_SURFACE_BLEND) : undefined
  const effectiveBackground = mutedBackground ?? surface

  // Plain text / SGR reset must retain the existing Shell output color.
  if (foreground.equals(defaultForeground) && !background) return { fg: foreground }

  let mutedForeground = foreground.equals(defaultForeground)
    ? foreground
    : blend(foreground, defaultForeground, FOREGROUND_NEUTRAL_BLEND)

  if (contrastRatio(mutedForeground, effectiveBackground) < MIN_TEXT_CONTRAST) {
    const target = contrastRatio(defaultForeground, effectiveBackground) >= MIN_TEXT_CONTRAST
      ? defaultForeground
      : RGBA.fromInts(255, 255, 255)
    // Find the least adjustment that makes unusually dark ANSI colors readable.
    let low = 0
    let high = 1
    for (let step = 0; step < 10; step++) {
      const middle = (low + high) / 2
      if (contrastRatio(blend(mutedForeground, target, middle), effectiveBackground) >= MIN_TEXT_CONTRAST) {
        high = middle
      } else {
        low = middle
      }
    }
    mutedForeground = blend(mutedForeground, target, high)
  }

  return { fg: mutedForeground, bg: mutedBackground }
}
