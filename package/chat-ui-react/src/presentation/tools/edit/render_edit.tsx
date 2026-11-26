import { useMemo, useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import { DiffBubble, lines } from "../diff/diff_view.shared_leaf.js"
import { useToolFilePath } from "../file_path.shared_leaf.js"
import { ToolFileIcon } from "../file_icon.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./styles.css"

/** Exact animated Pencil.svg supplied for edit and edit_file. */
function PencilToolIcon() {
  return <svg xmlns="http://www.w3.org/2000/svg" width={15} height={15}
    viewBox="0 0 24 24" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <g strokeWidth={2}>
        <path strokeDasharray="56" d="M3 21l2 -6l11 -11c1 -1 3 -1 4 0c1 1 1 3 0 4l-11 11l-6 2">
          <animate fill="freeze" attributeName="stroke-dashoffset" dur="0.6s" values="56;0"/>
        </path>
        <path strokeDasharray="8" strokeDashoffset="8" d="M15 5l4 4">
          <animate fill="freeze" attributeName="stroke-dashoffset" begin="0.6s" dur="0.2s" to="0"/>
        </path>
      </g>
      <path strokeDasharray="8" strokeDashoffset="8" d="M6 15l3 3">
        <animate fill="freeze" attributeName="stroke-dashoffset" begin="0.8s" dur="0.2s" to="0"/>
      </path>
    </g>
  </svg>
}

type EditProps = {
  oldContent?: string
  newContent?: string
  path: string
  startLine?: number
  context?: number
  copyText?: (text: string) => Promise<void>
}

/** The Edit presenter owns its copy timer for each expanded diff mount. */
function EditDiffBubble(props: {
  path: string; oldContent: string; newContent: string; startLine: number
  context: number; copyText?: (text: string) => Promise<void>
}) {
  const feedback = useCopyFeedback()
  return <DiffBubble mode="edit" {...props} copyFeedback={feedback} CopyIcon={Icon}/>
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
      data-tool-default-collapsed={canExpand ? "true" : undefined}
      onClick={() => setExpanded((open) => !open)}
      title={fullPath}>
      <span className="tool-indicator" data-tool-icon="pencil-animated"><PencilToolIcon/></span>
      <span className="edit-tool__heading">
        <span className="tool-title edit-tool__name">{translate("tool.edit")}</span>
        <ToolFileIcon name={filename} directory={false} FallbackIcon={Icon}/>
        <span className="edit-tool__path" title={fullPath}>{filename}</span>
      </span>
      {hasResult && <span className="edit-tool__stats" aria-label={`${added} lines added, ${removed} lines removed`}>
        <span className="edit-tool__added">+{added}</span>
        <span className="edit-tool__removed">-{removed}</span>
      </span>}
      {canExpand && <Icon name="chevron" size={14} className={`edit-tool__chevron${expanded ? " is-open" : ""}`}/>}
    </button>
    {expanded && hasResult && <EditDiffBubble path={fullPath} oldContent={oldContent} newContent={newContent}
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
