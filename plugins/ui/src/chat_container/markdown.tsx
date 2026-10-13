import type { ReactNode } from "react"

/** Text-safe markdown: model HTML is never injected as executable markup. */
export function renderMarkdown(content: string) {
  const inline = (value: string): ReactNode => value.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g).map((chunk, index) => {
    if (chunk.startsWith("`") && chunk.endsWith("`")) return <code key={index}>{chunk.slice(1, -1)}</code>
    if (chunk.startsWith("**") && chunk.endsWith("**")) return <strong key={index}>{chunk.slice(2, -2)}</strong>
    const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(chunk)
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a>
    return chunk
  })
  const blocks: ReactNode[] = []
  let code: string[] = []
  let codeOpen = false
  content.split("\n").forEach((line, index) => {
    if (line.startsWith("```")) {
      if (codeOpen) { blocks.push(<pre className="markdown-code" key={"c" + index}><code>{code.join("\n")}</code></pre>); code = [] }
      codeOpen = !codeOpen
    } else if (codeOpen) code.push(line)
    else if (/^#{1,3} /.test(line)) blocks.push(<h3 key={index}>{inline(line.replace(/^#{1,3} /, ""))}</h3>)
    else if (/^[-*] /.test(line)) blocks.push(<div className="md-list" key={index}>• {inline(line.slice(2))}</div>)
    else if (line.trim()) blocks.push(<p key={index}>{inline(line)}</p>)
    else blocks.push(<div key={index} className="md-break"/>)
  })
  if (codeOpen) blocks.push(<pre key="last" className="markdown-code"><code>{code.join("\n")}</code></pre>)
  return <div className="markdown">{blocks}</div>
}
