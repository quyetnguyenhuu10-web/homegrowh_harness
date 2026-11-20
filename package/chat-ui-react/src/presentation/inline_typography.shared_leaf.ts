/**
 * @shared-leaf-reason: Stateless CSS custom-property readers shared by the
 * Markdown, chart and terminal views, with the same SSR fallback semantics.
 * @shared-leaf-alternatives: Duplicated DOM parsing drifts fallback/validation;
 * routing unrelated renderers through one another adds ownership coupling.
 */
/** Presentation-only CSS names configured directly in chat_container/theme.css. */
export const inlineTypographyNames = {
  terminalForeground: "--chat-workspace-terminal-output-foreground-text-color",
  terminalFontFamily: "--chat-workspace-terminal-output-font-family",
  terminalFontSize: "--chat-workspace-terminal-output-font-size",
  mermaidPrimaryText: "--chat-workspace-mermaid-primary-node-text-color",
  mermaidSecondaryText: "--chat-workspace-mermaid-secondary-node-text-color",
  mermaidTertiaryText: "--chat-workspace-mermaid-tertiary-node-text-color",
  mermaidGeneralText: "--chat-workspace-mermaid-general-label-text-color",
  mermaidFontFamily: "--chat-workspace-mermaid-label-font-family",
  chartXAxisText: "--chat-workspace-chart-x-axis-tick-text-color",
  chartYAxisText: "--chat-workspace-chart-y-axis-tick-text-color",
  chartCartesianLegendText: "--chat-workspace-chart-cartesian-legend-text-color",
  chartPieLegendText: "--chat-workspace-chart-pie-legend-text-color",
  chartCartesianTooltipText: "--chat-workspace-chart-cartesian-tooltip-text-color",
  chartPieTooltipText: "--chat-workspace-chart-pie-tooltip-text-color",
  chartXAxisFontSize: "--chat-workspace-chart-x-axis-tick-font-size",
  chartYAxisFontSize: "--chat-workspace-chart-y-axis-tick-font-size",
  chartCartesianLegendFontSize: "--chat-workspace-chart-cartesian-legend-font-size",
  chartPieLegendFontSize: "--chat-workspace-chart-pie-legend-font-size",
  chartCartesianTooltipFontSize: "--chat-workspace-chart-cartesian-tooltip-font-size",
  chartPieTooltipFontSize: "--chat-workspace-chart-pie-tooltip-font-size",
} as const

/** SSR-safe: missing DOM/custom property leaves the original presentation value intact. */
export function readInlineTypography(element: Element | null, cssName: string, fallback: string): string {
  if (!element || typeof window === "undefined" || typeof window.getComputedStyle !== "function")
    return fallback
  try {
    return window.getComputedStyle(element).getPropertyValue(cssName).trim() || fallback
  } catch {
    return fallback
  }
}

/** Xterm and Recharts consume numeric pixel sizes instead of CSS length strings. */
export function readInlinePixelSize(element: Element | null, cssName: string, fallback: number): number {
  const configured = readInlineTypography(element, cssName, `${fallback}px`)
  const match = /^([\d]+(?:\.[\d]+)?)px$/.exec(configured)
  if (!match) return fallback
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** The tooltip originally had no font-size declaration: "inherit" preserves that. */
export function readInlineOptionalFontSize(element: Element | null, cssName: string): string | undefined {
  const configured = readInlineTypography(element, cssName, "inherit")
  return configured === "inherit" ? undefined : /^\d+(?:\.\d+)?(?:px|rem|em|%)$/.test(configured)
    ? configured : undefined
}
