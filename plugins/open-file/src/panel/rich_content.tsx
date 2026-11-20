import { useMemo } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeRaw from "rehype-raw"
import rehypeSlug from "rehype-slug"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import rehypeKatex from "rehype-katex"
import rehypeHighlight from "rehype-highlight"
import hljs from "highlight.js"
import "katex/dist/katex.min.css"
import "./rich_content.css"

const aliases: Record<string, string> = {
  ts: "typescript", tsx: "typescript", jsx: "javascript", js: "javascript", mjs: "javascript", cjs: "javascript",
  mts: "typescript", cts: "typescript", md: "markdown", markdown: "markdown", py: "python", rs: "rust",
  h: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", cs: "csharp", yml: "yaml", sh: "bash", zsh: "bash",
  ps1: "powershell", toml: "ini", env: "ini", txt: "plaintext", vue: "xml", svelte: "xml", html: "xml", svg: "xml",
}
export function codeLanguage(path: string) {
  const name = path.split("/").pop()?.toLowerCase() ?? ""
  if (/^dockerfile(?:\.|$)/u.test(name)) return "dockerfile"
  if (name === "makefile") return "makefile"
  const extension = name.split(".").pop() ?? ""
  const language = aliases[extension] ?? extension
  return hljs.getLanguage(language) ? language : "plaintext"
}
// Raw repository HTML is sanitized BEFORE trusted KaTeX/highlighting transforms.
const schema = { ...defaultSchema, attributes: { ...defaultSchema.attributes,
  code: [...(defaultSchema.attributes?.code ?? []), ["className", /^language-./u, "math-inline", "math-display"]],
} }
export function RichContent({ path, content, markdown, onNavigate }: {
  path: string; content: string; markdown: boolean; onNavigate(target: string): void
}) {
  const highlighted = useMemo(() => markdown ? "" : hljs.highlight(content, { language: codeLanguage(path), ignoreIllegals: true }).value, [content, path, markdown])
  if (!markdown) return <pre className="of-code"><code className={`hljs language-${codeLanguage(path)}`} dangerouslySetInnerHTML={{ __html: highlighted }} /></pre>
  return <article className="of-markdown"><Markdown remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[rehypeRaw, [rehypeSanitize, schema], [rehypeSlug, { prefix: "user-content-" }], [rehypeKatex, { trust: false, strict: "warn", maxExpand: 1000 }], [rehypeHighlight, { detect: false }]]}
    components={{
      a: ({ href, children }) => {
        if (!href) return <span>{children}</span>
        if (href.startsWith("#")) return <a href={href} onClick={event => {
          event.preventDefault()
          const article = event.currentTarget.closest("article")
          let anchor: string
          try { anchor = decodeURIComponent(href.slice(1)) } catch { return }
          const target = article ? [...article.querySelectorAll("[id]")].find(item => item.id === anchor || item.id === `user-content-${anchor}`) : undefined
          target?.scrollIntoView({ block: "start" })
        }}>{children}</a>
        const external = /^(https?:|mailto:)/iu.test(href)
        return <a href={external ? href : "#"} target={external ? "_blank" : undefined} rel="noreferrer noopener"
          onClick={external ? undefined : event => { event.preventDefault(); onNavigate(href) }}>{children}</a>
      },
      // Never send repository text/paths to remote image servers; no tracking or local path leak.
      img: ({ alt }) => <span className="of-image-placeholder" title={alt}>▧ {alt ?? "Image"}</span>,
    }}>{content}</Markdown></article>
}
