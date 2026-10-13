import { CodePane, ToolFailure, ToolFrame, firstLines } from "../common.js"
export type GrepResult = { title: string; metadata: { matches: number; truncated: boolean }; output: string }
/** Same TUI grep(pattern, path, include, success, result, failureMessage). */
export function grep(pattern: string, path: string, include: string[], success: boolean, result: GrepResult | null, failureMessage = "") {
  return <ToolFrame title={success ? "Search in files" : "Text search failed"} icon="radar" subject={pattern}
    outcome={success && result ? `${result.metadata.matches} matches` : "Error"} failed={!success}
    preview={success ? <><div className="tool-preview__path">{path || "Workspace"}{result?.metadata.truncated ? " · truncated" : ""}</div>
      {firstLines(result?.output ?? "", 2).map((line, i) => <div key={i} className="tool-preview__match">{line}</div>)}</>
      : <ToolFailure message={failureMessage || "grep failed"}/>} collapsible={success && !!result?.output}>
    {success && result && <>
      <div className="tool-technical">Search “{pattern}” in {path || "Workspace"}{include.length > 0 ? ` · include ${include.join(", ")}` : ""}</div>
      <CodePane content={result.output} maxLines={16}/></>}
  </ToolFrame>
}
