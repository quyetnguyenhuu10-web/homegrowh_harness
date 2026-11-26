import { useMemo, useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { DiffBubble, lines } from "../diff/diff_view.shared_leaf.js"
import { useToolFilePath } from "../file_path.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler uses the stylesheet side effect
import "./styles.css"

/** Write's own mounted diff controls its copy-success timer and icon. */
function WriteDiffBubble(props: {
  path: string; newContent: string; copyText?: (text: string) => Promise<void>
}) {
  const feedback = useCopyFeedback()
  return <DiffBubble mode="write" oldContent="" {...props} copyFeedback={feedback} CopyIcon={Icon}/>
}

function Write({ content, path, copyText }: {
  content?: string
  path: string
  copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const { fullPath, filename } = useToolFilePath(path)
  const hasResult = typeof content === "string"
  const canExpand = hasResult
  const added = useMemo(() => lines(content ?? "").length, [content])

  return <section className="tool-row write-tool" data-expanded={expanded}>
    <button type="button" className="tool-header write-tool__summary"
      aria-expanded={canExpand ? expanded : undefined} disabled={!canExpand}
      data-tool-default-collapsed={canExpand ? "true" : undefined}
      onClick={() => setExpanded((open) => !open)} title={fullPath}>
      <span className="tool-indicator" data-tool-icon="file-plus-2"><Icon name="file-plus-2" size={15}/></span>
      <span className="write-tool__heading">
        <span className="tool-title write-tool__name">{translate("tool.write")}</span>
        <span className="write-tool__path" title={fullPath}>{expanded ? filename : fullPath}</span>
      </span>
      {hasResult && <span className="write-tool__added" aria-label={`${added} lines written`}>+{added}</span>}
      {canExpand && <Icon name="chevron" size={14} className={`write-tool__chevron${expanded ? " is-open" : ""}`}/>}
    </button>
    {expanded && hasResult && <WriteDiffBubble path={fullPath} newContent={content}
      copyText={copyText}/>}
  </section>
}

/** Presentation-only file write; Pierre colors the supplied content green,
 * without comparing the file with an inferred previous version. */
export function write(content: string | undefined, path: string, copyText?: (text: string) => Promise<void>) {
  return <Write content={content} path={path} copyText={copyText}/>
}
