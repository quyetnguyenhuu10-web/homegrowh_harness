import { AnimatedMarkdown } from "flowtoken"
import { memo, useMemo, type ReactNode } from "react"
import { markdownCodeCopyClick, markdownRenderBlocks } from "./markdown.js"
// oxlint-disable-next-line import/no-unassigned-import -- FlowToken's native fade keyframes
import "flowtoken/dist/styles.css"

// Preserve the existing code and image DOM/CSS. FlowToken's default code
// presenter inserts a nested, light-themed syntax-highlighter bubble that
// would alter the Desktop's code block layout during every streamed frame.
const components = {
  code: ({ children, className }: { children?: ReactNode; className?: string }) =>
    <code className={className}>{children}</code>,
  img: ({ src, alt }: { src?: string; alt?: string }) =>
    <img src={src} alt={alt} loading="lazy"/>,
}

/** FlowToken owns only the token appearance; Markdown sanitization remains
 * with @hh/ui. Passing the existing HTML-disabled markdown-it output avoids
 * enabling FlowToken's rehype-raw on untrusted model-supplied HTML.
 * sep=diff preserves previously painted words while new text fades in.
 */
const StreamingMarkdown = memo(function StreamingMarkdown({ content, copyText }: {
  content: string; copyText?: (text: string) => Promise<void>
}) {
  // Parse with the full reference environment each time. Only changed block
  // HTML reaches FlowToken's second Markdown/HTML parser; completed paragraphs
  // keep their component, animation state and DOM while the tail grows.
  const blocks = useMemo(() => markdownRenderBlocks(content), [content])
  return <div className="markdown markdown--streaming"
    onClick={event => markdownCodeCopyClick(event, copyText)}>
    {blocks.map(block => <AnimatedMarkdown key={block.id} content={block.html}
      animation="fadeIn" animationDuration="0.4s" animationTimingFunction="ease-out" sep="diff"
      customComponents={components}/>)}
  </div>
})

export function streamFade(content: string, copyText?: (text: string) => Promise<void>) {
  return <StreamingMarkdown content={content} copyText={copyText}/>
}
