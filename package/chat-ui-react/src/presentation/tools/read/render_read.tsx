import { ToolFileIcon } from "../file_icon.shared_leaf.js"
import { fileName } from "../file_path.shared_leaf.js"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"

/** Exact BookOpen3.svg supplied for the read tool indicator. */
function ReadBookIcon() {
  return <svg xmlns="http://www.w3.org/2000/svg" width={15} height={15}
    viewBox="0 0 24 24" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeLinecap="round"
      strokeLinejoin="round" strokeMiterlimit={10}>
      <path d="m11.5 23.5l-9-5v-17l9 5l9-5v17z"/>
      <path d="M2.5 4.227L.5 3.5v17l11 3l11-3v-17l-2 .727m-9 2.273v17"/>
    </g>
  </svg>
}

/** UI-only classification: trust the native read result's type marker when
 * present. A trailing separator also explicitly denotes a folder. Do not
 * guess from extensionless paths: files can be extensionless too. */
function isDirectoryRead(path?: string, output?: string): boolean {
  const type = output?.match(/^<path>[^\r\n]*<\/path>\r?\n<type>(directory|file)<\/type>(?:\r?\n|$)/)?.[1]
  return type === "directory" || (type === undefined && /[\\/]$/.test(path ?? ""))
}

/** Read's offset is a 1-based first line; limit is a count, not the end line.
 * Do not fabricate an upper bound when the request did not supply one. */
function readLineRange(offset?: number, limit?: number): { start: number; end: number } | null {
  const start = offset ?? 1
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(limit) || limit === undefined || limit < 1)
    return null
  const end = start + limit - 1
  return Number.isSafeInteger(end) ? { start, end } : null
}

/** The file name must be between the operation and optional pinned line range.
 * Original paths, read arguments and results remain untouched in native data. */
export function read(path?: string, offset?: number, limit?: number, output?: string) {
  const directory = isDirectoryRead(path, output)
  const name = fileName(path ?? "")
  const range = !directory && readLineRange(offset, limit)
  const heading = directory ? translate("tool.read.directory") : translate("tool.read")
  return <section className="tool-row read-tool">
    <div className="tool-header read-tool__header">
      <span className="tool-indicator" data-tool-icon="book-open-3">
        <ReadBookIcon/>
      </span>
      <div className="tool-heading read-tool__heading">
        <span className="tool-title read-tool__name">{heading}</span>
        {path !== undefined && <ToolFileIcon name={name} directory={directory} FallbackIcon={Icon}/>}
        <span className="tool-subject read-tool__path" title={path}>{name}</span>
        {range && <span className="read-tool__range">{translate("tool.read.lines", range)}</span>}
      </div>
    </div>
  </section>
}
