import { useMemo, useState } from "react"
import { Icon } from "../../icons.js"
import { DiffBubble, lines } from "../diff/diff_view.shared_leaf.js"
import { useToolFilePath } from "../file_path.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./styles.css"

type EditProps = {
  oldContent?: string
  newContent?: string
  path: string
  startLine?: number
  context?: number
  copyText?: (text: string) => Promise<void>
}

function Edit({ oldContent, newContent, path, startLine, context, copyText }: EditProps) {
  const [expanded, setExpanded] = useState(false)
  const { fullPath, filename } = useToolFilePath(path)
  const hasResult = typeof oldContent === "string" && typeof newContent === "string"
  const canExpand = hasResult
  const added = useMemo(() => lines(newContent ?? "").length, [newContent])
  const removed = useMemo(() => lines(oldContent ?? "").length, [oldContent])

  return <section className="tool-row edit-tool" data-expanded={expanded}>
    <button type="button" className="tool-header edit-tool__summary"
      aria-expanded={canExpand ? expanded : undefined} disabled={!canExpand}
      onClick={() => setExpanded((open) => !open)}
      title={fullPath}>
      <span className="tool-indicator" data-tool-icon="pencil"><Icon name="pencil" size={15}/></span>
      <span className="edit-tool__heading">
        <span className="tool-title edit-tool__name">Edit</span>
        <span className="edit-tool__path" title={fullPath}>{expanded ? filename : fullPath}</span>
      </span>
      {hasResult && <span className="edit-tool__stats" aria-label={`${added} lines added, ${removed} lines removed`}>
        <span className="edit-tool__added">+{added}</span>
        <span className="edit-tool__removed">-{removed}</span>
      </span>}
      {canExpand && <Icon name="chevron" size={14} className={`edit-tool__chevron${expanded ? " is-open" : ""}`}/>}
    </button>
    {expanded && hasResult && <DiffBubble mode="edit" path={fullPath} oldContent={oldContent} newContent={newContent}
      startLine={startLine ?? 1} context={context ?? 0} copyText={copyText}/>}
  </section>
}

/** Same tool contract as TUI; Pierre colors old/new replacement snippets,
 * without interpreting the operation as a whole-file diff. */
export function edit(oldContent: string | undefined, newContent: string | undefined, path: string,
  startLine?: number, context?: number, copyText?: (text: string) => Promise<void>) {
  return <Edit oldContent={oldContent} newContent={newContent} path={path}
    startLine={startLine} context={context} copyText={copyText}/>
}
