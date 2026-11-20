/** Stateless DOM/SVG icon factory used by Extension Store and Overview.
 * @shared-leaf-reason: Both independent Host views must render identical package asset,
 * brand and glyph SVGs. Only a DOM factory, no extension lifecycle or tab state.
 * @shared-leaf-alternatives: The Overview formerly depended on the full stateful
 * Extension Workspace merely to draw one glyph; cloning vectors would drift.
 */
import { createElement, Globe } from "lucide"

// OpenAI / ChatGPT knot mark (Simple Icons vector, CC0, 24x24).
// https://github.com/simple-icons/simple-icons
const openaiMarkPath = "M22.282 9.821a6 6 0 0 0-.516-4.91 6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9 6.05 6.05 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206 6 6 0 0 0 3.997-2.9 6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023-.141-.085-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"

// Codex command-glyph mark, 24px brand vector (Codex logomark).
const codexMarkPath = "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"

export const extensionIcon = (icon: string, iconUrl?: string): Element => {
  // Package-owned SVGs must never silently render the generic four-square fallback.
  if (icon.startsWith("asset:") && !iconUrl)
    throw Error(`Extension icon asset was not resolved: ${icon}`)
  if (iconUrl) {
    // Preserve the asset's original SVG paints everywhere (rail, home, tabs,
    // catalog and overview). CSS masks reduce multicolor logos to currentColor.
    const asset = document.createElement("img")
    asset.className = "icon extension-asset-icon"
    asset.src = iconUrl
    asset.alt = ""
    asset.setAttribute("aria-hidden", "true")
    return asset
  }
  // Every extension glyph, including Lucide-based ones, must share the same
  // .icon class so Host placement CSS applies one size to every extension.
  if (icon === "browser") return createElement(Globe, { class: "icon", width: 20, height: 20,
    "stroke-width": 1.7, "aria-hidden": "true" }) as SVGSVGElement
  const element = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  element.classList.add("icon")
  // Normalize intrinsic padding of inline marks: a fixed CSS width/height
  // alone is insufficient when SVG paths occupy different viewBox fractions.
  element.setAttribute("viewBox", icon === "extensions" ? "0 0 16 16"
    : icon === "git" ? "1 1 22 22"
    : icon === "codex" || icon === "openai" ? "-1 -1 26 26"
    : "0 0 24 24")
  element.setAttribute("aria-hidden", "true")
  if (icon !== "extensions" && icon !== "openai" && icon !== "codex") {
    element.style.fill = "none"
    element.style.stroke = "currentColor"
    element.style.strokeWidth = "1.7"
  } else if (icon === "extensions" || icon === "openai" || icon === "codex") {
    // Filled SVGs default to black when used outside the Extensions rail.
    // Let every consumer inherit its foreground instead of relying on a
    // rail-specific CSS fill override.
    element.style.fill = "currentColor"
  }
  // Git icon matches the existing demo's #i-git symbol exactly:
  // three circular nodes and its connecting branch, not a custom dot-path.
  if (icon === "git") {
    for (const [cx, cy] of [[6, 4], [6, 20], [18, 7]]) {
      const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle")
      circle.setAttribute("cx", String(cx))
      circle.setAttribute("cy", String(cy))
      circle.setAttribute("r", "2")
      element.append(circle)
    }
  }
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
  path.setAttribute("d", icon === "codex" ? codexMarkPath : icon === "openai" ? openaiMarkPath : icon === "extensions"
    ? "M15 4.95703C15 4.58711 14.8563 4.24054 14.5949 3.97992L12.0096 1.39234C11.4879 0.86922 10.5788 0.86922 10.0571 1.39234L8 3.45119V3.32321C8 2.55068 7.37187 1.922 6.6 1.922H2.4C1.62813 1.922 1 2.55068 1 3.32321V13.5988C1 14.3713 1.62813 15 2.4 15H12.6667C13.4385 15 14.0667 14.3713 14.0667 13.5988V9.39514C14.0667 8.62261 13.4385 7.99393 12.6667 7.99393H12.5379L14.5949 5.93508C14.8553 5.67445 15 5.32602 15 4.95703ZM2.4 2.85521H6.6C6.85667 2.85521 7.06667 3.06446 7.06667 3.32228V7.99299H1.93333V3.32228C1.93333 3.06446 2.14333 2.85521 2.4 2.85521ZM1.93333 13.5979V8.92714H7.06667V14.0649H2.4C2.14333 14.0649 1.93333 13.8547 1.93333 13.5979ZM13.1333 9.39421V13.5979C13.1333 13.8547 12.9233 14.0649 12.6667 14.0649H8V8.92714H12.6667C12.9233 8.92714 13.1333 9.13638 13.1333 9.39421ZM8 7.99299V6.46287L9.5288 7.99299H8ZM13.9351 5.2737L11.3488 7.86221C11.1789 8.03223 10.8859 8.03223 10.716 7.86221L8.12973 5.2737C8.0448 5.18963 7.99813 5.07753 7.99813 4.95796C7.99813 4.83839 8.0448 4.7263 8.12973 4.64129L10.716 2.05278C10.8009 1.96777 10.9129 1.92106 11.0324 1.92106C11.1519 1.92106 11.2639 1.96777 11.3488 2.05278L13.9351 4.64129C14.02 4.72536 14.0667 4.83746 14.0667 4.95703C14.0667 5.0766 14.02 5.1887 13.9351 5.2737Z"
    : icon === "chevron" ? "m6 9 6 6 6-6"
    : icon === "refresh" ? "M20 11a8 8 0 1 0-2.35 5.65M20 4v7h-7"
    : icon === "git"
    ? "M6 6v12M6 11h7a5 5 0 0 0 5-5"
    : "M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z")
  element.append(path)
  return element
}
