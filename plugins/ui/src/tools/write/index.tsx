import { useMemo, useState } from "react"
import { Icon } from "../../icons.js"
import { DiffBubble } from "../diff/index.js"
import { useToolFilePath } from "../file_path.js"
import { lines } from "../common.js"
import "./styles.css"

function Write({ content, path, success, failureMessage }: {
  content: string
  path: string
  success: boolean
  failureMessage: string
}) {
  const [expanded, setExpanded] = useState(false)
  const { fullPath, filename } = useToolFilePath(path)
  const added = useMemo(() => lines(content).length, [content])

  return <section className={`tool-row write-tool${success ? "" : " tone-failed"}`} data-expanded={expanded}>
    <button type="button" className="tool-header write-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} title={fullPath}>
      <span className="tool-indicator" data-tool-icon="file-plus-2"><Icon name="file-plus-2" size={15}/></span>
      <span className="write-tool__heading">
        <span className="tool-title write-tool__name">Write</span>
        <span className="write-tool__path" title={fullPath}>{expanded ? filename : fullPath}</span>
      </span>
      {success
        ? <span className="write-tool__added" aria-label={`${added} lines written`}>+{added}</span>
        : <span className="write-tool__failed">Failed</span>}
      <Icon name="chevron" size={14} className={`write-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && (success
      ? <DiffBubble mode="write" path={fullPath} oldContent="" newContent={content}/>
      : <div className="write-tool__error">{failureMessage || "Write failed"}</div>)}
  </section>
}

/** TUI-compatible API: write(content, path, success, failureMessage). */
export function write(content: string, path: string, success: boolean, failureMessage = "") {
  return <Write content={content} path={path} success={success} failureMessage={failureMessage}/>
}
