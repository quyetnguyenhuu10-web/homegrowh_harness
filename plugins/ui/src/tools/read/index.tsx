import { CodePane, ToolFailure, ToolFrame, countLines, firstLines, pathParts } from "../common.js"
import readBookUrl from "./open-book.svg"

/** Same argument order as TUI read(filePath, offset, limit, output, success, failureMessage). */
export function read(filePath: string, offset: number, limit: number, output: string, success: boolean, failureMessage = "") {
  const body = output.replace(/\r/g, "").match(/<content>\n?([\s\S]*?)\n?<\/content>/)?.[1]
    ?? output.replace(/\r/g, "").match(/<entries>\n?([\s\S]*?)\n?<\/entries>/)?.[1] ?? output
  const path = filePath.replace(/\\/g, "/")
  return <ToolFrame title={success ? "Read file" : "Read failed"} subject={pathParts(filePath).filename}
    icon={<span className="tool-read-book" aria-hidden="true"
    style={{ maskImage: `url("${readBookUrl}")`, WebkitMaskImage: `url("${readBookUrl}")` }}/>}
    outcome={success ? `${countLines(body)} lines` : "Error"} failed={!success}
    preview={success
      ? <><div className="tool-preview__path">{path}</div>
          {firstLines(body, 1).map((line, i) => <div className="tool-preview__excerpt" key={i}>{line}</div>)}</>
      : <><div className="tool-preview__path">{path}</div><ToolFailure message={failureMessage}/></>}
    collapsible={success && !!body}>
    {success && <>
      <div className="tool-technical">Lines from {offset}, maximum {limit}</div>
      <CodePane content={body}/>
    </>}
  </ToolFrame>
}
