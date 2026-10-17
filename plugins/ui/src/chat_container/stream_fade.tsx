import { AnimatedMarkdown } from "flowtoken"
import type { ReactNode } from "react"
import { markdownTokenToHtml } from "./markdown.js"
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
export function streamFade(content: string) {
  return <div className="markdown">
    <AnimatedMarkdown content={markdownTokenToHtml(content)}
      animation="fadeIn" animationDuration="0.4s" animationTimingFunction="ease-out" sep="diff"
      customComponents={components}/>
  </div>
}
