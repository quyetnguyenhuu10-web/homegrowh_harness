import { CodePane, ToolFailure, ToolFrame, firstLines } from "../common.js"
export type GlobResult = { title: string; metadata: { count: number; truncated: boolean }; output: string }
/** Same TUI glob(pattern, path, success, result, failureMessage). */
export function glob(pattern: string, path: string, success: boolean, result: GlobResult | null, failureMessage = "") {
  return <ToolFrame title={success ? "Find files" : "File search failed"} icon="radar" subject={pattern}
    outcome={success && result ? `${result.metadata.count} found` : "Error"} failed={!success}
    preview={success
      ? <><div className="tool-preview__path">{path || "Workspace"}{result?.metadata.truncated ? " · truncated" : ""}</div>
        {firstLines(result?.output ?? "", 2).map((entry, i) => <div className="tool-preview__match" key={i}>{entry}</div>)}</>
      : <ToolFailure message={failureMessage || "glob failed"}/>} collapsible={success && !!result?.output}>
    {success && result && <><div className="tool-technical">Pattern {pattern} · path {path || "Workspace"} · {result.metadata.count} reported matches</div>
      <CodePane content={result.output} maxLines={16}/></>}
  </ToolFrame>
}
