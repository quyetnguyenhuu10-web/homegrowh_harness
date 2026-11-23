/** Pure, deterministic 2D projection of a light fabric flag attached to a mast.
 * A travelling wave grows towards the loose tip; two slower gust frequencies
 * modulate its strength. Each cross-section remains joined at the trailing
 * point, and both mast attachment points are exact and stationary.
 *
 * There is no random-per-frame jitter: motion is continuous in time. The
 * intentionally small bounds keep the existing 18px Lucide Goal recognizable.
 */
export type FlagFrame = {
  outline: string
  shadow: string
  highlight: string
  shadowOpacity: number
  highlightOpacity: number
  tipX: number
  tipY: number
}

export const FLAG_BASE_PERIOD_SECONDS = 2.65

const num = (value: number) => Number(value.toFixed(3))

export function sampleFlagMotion(
  seconds: number, strength = 1, phaseOffset = 0,
): FlagFrame {
  const wind = Math.max(0, Math.min(1.8, strength))
  // Stronger wind increases both excursion and travel rate, not just scale.
  const speed = 0.82 + 0.18 * wind
  const phase = seconds * (Math.PI * 2 / FLAG_BASE_PERIOD_SECONDS) * speed + phaseOffset
  const gust = 0.84 + 0.18 * Math.sin(seconds * 0.73 + phaseOffset * 0.6)
    + 0.085 * Math.sin(seconds * 1.39 + 1.1)

  // v=0 upper hem, v=1 lower hem. The shared wave at the free tip is
  // independent of v; cloth twist vanishes both at the mast and at the tip.
  const point = (u: number, v: number) => {
    const travel = phase - u * 5.8
    const envelope = Math.pow(u, 1.55) * wind * gust
    const wave = envelope * (0.8 * Math.sin(travel)
      + 0.19 * Math.sin(phase * 1.67 - u * 10.2 + 0.8))
    const twist = 0.45 * wind * gust * u * (1 - u)
      * Math.sin(travel - 1.2) * (2 * v - 1)
    const lateral = 0.34 * envelope * Math.sin(phase * 0.88 - u * 4.7)
    const x = 12 + 8 * u + lateral
    const y = 6 + (v - 0.5) * 8 * (1 - u) + wave + twist
    return { x, y }
  }

  const coords = ({ x, y }: { x: number; y: number }) => `${num(x)} ${num(y)}`
  const trace = (a: number, b: number, close = true) => {
    const steps = Math.max(2, Math.ceil((b - a) * 14))
    const tops = Array.from({ length: steps + 1 }, (_, i) => point(a + (b - a) * i / steps, 0))
    const bottoms = Array.from({ length: steps + 1 }, (_, i) => point(a + (b - a) * i / steps, 1))
    const path = `M${coords(tops[0])}`
      + tops.slice(1).map(p => ` L${coords(p)}`).join("")
      + bottoms.reverse().map(p => ` L${coords(p)}`).join("")
    return close ? path + " Z" : path
  }

  const tip = point(1, 0.5)
  return {
    outline: trace(0, 1),
    // These highlight/shadow patches travel with the cloth instead of being
    // stationary vertical lines painted on a changing silhouette.
    shadow: trace(0.23, 0.43) + " " + trace(0.65, 0.83),
    highlight: trace(0.42, 0.58),
    shadowOpacity: num(0.12 + 0.16 * (0.5 + 0.5 * Math.cos(phase - 2.0))),
    highlightOpacity: num(0.075 + 0.12 * (0.5 + 0.5 * Math.sin(phase - 2.9))),
    tipX: num(tip.x),
    tipY: num(tip.y),
  }
}
