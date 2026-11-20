import { memo, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react"
import { Streamdown } from "streamdown"
import { inlineTypographyNames, readInlineTypography } from "../inline_typography.shared_leaf.js"
// Plugin CSS stays within the plugin-owned browser bundle; the backend imports none of this.
// oxlint-disable-next-line import/no-unassigned-import
import "katex/dist/katex.min.css"
// oxlint-disable-next-line import/no-unassigned-import
import "streamdown/styles.css"
// FlowToken owns the 400ms fade keyframes; Streamdown alone parses and renders
// the Markdown tree, including incomplete streaming blocks.
// oxlint-disable-next-line import/no-unassigned-import
import "flowtoken/dist/styles.css"
// Only native Tailwind utilities, compiled from Streamdown's own class names.
import "./streamdown.generated.css"

/** Public ChatContainer composes the parser plugins, chart renderer, clipboard
 * gateway and header DOM observer. This mounted reply owns only their effects,
 * so standalone Markdown state never reaches sibling implementation leaves. */
export type StreamdownRenderingAssets = {
  plugins: ComponentProps<typeof Streamdown>["plugins"]
  rehypePlugins: ComponentProps<typeof Streamdown>["rehypePlugins"]
  attachClipboard(copyText: (text: string) => Promise<void>, onError: (error: unknown) => void): () => void
  attachHeaderLabels(container: HTMLElement): () => void
}

// Keep FlowToken's visual fade while allowing Streamdown to identify *new*
// words in its own HAST. Never send rendered HTML through AnimatedMarkdown:
// that would parse the reply twice and swap its DOM when the stream ends.
const flowTokenAnimation = { animation: "fadeIn", duration: 400, easing: "ease-out", stagger: 0 } as const

/** One Markdown tree for live deltas and persisted replies. Session/DB are unchanged.
 * Streamdown sanitizes untrusted Markdown and repairs unfinished tokens.
 */
export const StreamdownReply = memo(function StreamdownReply({
  content, streaming, copyText, onCopyError, rendering,
}: { content: string; streaming: boolean; copyText?: (text: string) => Promise<void>;
  onCopyError?: (error: unknown) => void; rendering: StreamdownRenderingAssets }) {
  const portal = useRef<HTMLDivElement>(null)
  const [mermaidText, setMermaidText] = useState({
    primaryTextColor: "#ededed",
    secondaryTextColor: "#ededed",
    tertiaryTextColor: "#ededed",
    textColor: "#ededed",
    fontFamily: "Segoe UI, sans-serif",
  })
  useLayoutEffect(() => {
    const element = portal.current
    if (!element) return
    const next = {
      primaryTextColor: readInlineTypography(element, inlineTypographyNames.mermaidPrimaryText, "#ededed"),
      secondaryTextColor: readInlineTypography(element, inlineTypographyNames.mermaidSecondaryText, "#ededed"),
      tertiaryTextColor: readInlineTypography(element, inlineTypographyNames.mermaidTertiaryText, "#ededed"),
      textColor: readInlineTypography(element, inlineTypographyNames.mermaidGeneralText, "#ededed"),
      fontFamily: readInlineTypography(element, inlineTypographyNames.mermaidFontFamily, "Segoe UI, sans-serif"),
    }
    setMermaidText(current => Object.keys(next).every(key =>
      current[key as keyof typeof next] === next[key as keyof typeof next]) ? current : next)
  }, [])
  // Plain-text replies do not allocate a DOM observer. Once a streamed fence
  // starts, the same observer survives subsequent tokens and is disposed with
  // the row; Streamdown's own block-level diff and Shiki cache stay intact.
  const hasCodePresentation = /(?:^|\n)(?: {0,3}(?:`{3,}|~{3,})| {4}|\t)/u.test(content)
  useEffect(() => copyText ? rendering.attachClipboard(copyText, onCopyError ?? console.error) : undefined,
    [copyText, onCopyError, rendering])
  useLayoutEffect(() => hasCodePresentation && portal.current
    ? rendering.attachHeaderLabels(portal.current) : undefined, [hasCodePresentation, rendering])
  return <div className="dark w-full min-w-0" ref={portal}
    data-markdown-renderer="streamdown" data-markdown-features="md-ai-hybrid">
    <Streamdown
      className="w-full min-w-0 [&_[data-streamdown=table-header]]:sticky [&_[data-streamdown=table-header]]:top-0 [&_[data-streamdown=table-header]]:z-10"
      // Keep long tables in their native viewport so the column heading has a
      // vertical scroll container to stick to. Short tables keep natural height.
      tableMaxHeight="min(60vh, 480px)"
      // The native fullscreen is a sibling of the composer, not a child of
      // the scrolling transcript row. Otherwise its controls are clipped and
      // the composer overlays the modal despite the modal's z-index.
      portal={() => portal.current?.closest<HTMLElement>(".hh-chat-container") ?? null}
      // Do not switch parsers / block structure at end-of-stream. Historical
      // replies use the same layout, without replaying any fade animation.
      mode="streaming"
      isAnimating={streaming}
      animated={streaming ? flowTokenAnimation : false}
      // md_ai's original Shiki palette, without changing native code actions.
      shikiTheme={["slack-dark", "slack-dark"]}
      mermaid={{ config: { theme: "base", securityLevel: "strict",
        themeVariables: { background: "#191919", mainBkg: "#252525",
          primaryColor: "#292929", primaryTextColor: mermaidText.primaryTextColor, primaryBorderColor: "#777777",
          secondaryColor: "#343434", secondaryTextColor: mermaidText.secondaryTextColor,
          tertiaryColor: "#222222", tertiaryTextColor: mermaidText.tertiaryTextColor, lineColor: "#aaaaaa",
          textColor: mermaidText.textColor, fontFamily: mermaidText.fontFamily } } }}
      plugins={rendering.plugins}
      rehypePlugins={rendering.rehypePlugins}
      controls={{ code: { copy: true, download: true },
        table: { copy: true, download: true, fullscreen: true },
        mermaid: { copy: true, download: true, fullscreen: true, panZoom: true } }}
    >{content}</Streamdown>
  </div>
})
