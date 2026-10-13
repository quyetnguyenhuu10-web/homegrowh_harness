import { useMemo, useState } from "react"
import { Icon } from "../../icons.js"
import { DiffBubble } from "../diff/index.js"
import { useToolFilePath } from "../file_path.js"
import { lines } from "../common.js"
import "./styles.css"

type EditProps = {
  oldContent: string
  newContent: string
  path: string
  success: boolean
  startLine: number
  context: number
  failureMessage: string
}

function Edit({ oldContent, newContent, path, success, startLine, context, failureMessage }: EditProps) {
  const [expanded, setExpanded] = useState(false)
  const { fullPath, filename } = useToolFilePath(path)
  const added = useMemo(() => lines(newContent).length, [newContent])
  const removed = useMemo(() => lines(oldContent).length, [oldContent])

  return <section className={`tool-row edit-tool${success ? "" : " tone-failed"}`} data-expanded={expanded}>
    <button type="button" className="tool-header edit-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}
      title={fullPath}>
      <span className="tool-indicator" data-tool-icon="pencil"><Icon name="pencil" size={15}/></span>
      <span className="edit-tool__heading">
        <span className="tool-title edit-tool__name">Edit</span>
        <span className="edit-tool__path" title={fullPath}>{expanded ? filename : fullPath}</span>
      </span>
      <span className="edit-tool__stats" aria-label={`${added} lines added, ${removed} lines removed`}>
        <span className="edit-tool__added">+{added}</span>
        <span className="edit-tool__removed">-{removed}</span>
      </span>
      <Icon name="chevron" size={14} className={`edit-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && (success
      ? <DiffBubble mode="edit" path={fullPath} oldContent={oldContent} newContent={newContent}
        startLine={startLine} context={context}/>
      : <div className="edit-tool__error">{failureMessage || "Edit failed"}</div>)}
  </section>
}

/** Same public contract as TUI edit; diff is computed entirely in the renderer. */
export function edit(oldContent: string, newContent: string, path: string,
  success: boolean, startLine: number, context: number, failureMessage: string) {
  return <Edit oldContent={oldContent} newContent={newContent} path={path}
    success={success} startLine={startLine} context={context} failureMessage={failureMessage}/>
}
