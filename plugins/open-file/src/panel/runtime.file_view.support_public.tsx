import { useEffect, useRef, useState } from "react"
import { FileSpinner } from "./file_spinner.js"
import type { Client } from "./client.js"
import type { Changes, FileContent } from "../protocol.js"

type Renderer = typeof import("./rich_content.js").RichContent
type SourceRenderer = typeof import("./source_content.js").SourceContent
export function FileView({ client, epoch, path, tabKey = 0, changes, refreshToken, source, wordWrap, onToggleWordWrap, onError, onNavigate, onMissing }: {
  client: Client; epoch: number; path: string; tabKey?: number; repositoryPath: string; changes: Changes | null; refreshToken: number; source: boolean; wordWrap: boolean; onToggleWordWrap(): void; onError(cause: unknown): void; onNavigate(target: string): void; onMissing(path: string): void
}) {
  const [file, setFile] = useState<FileContent | null>(null)
  const [Renderer, setRenderer] = useState<Renderer | null>(null)
  const [SourceRenderer, setSourceRenderer] = useState<SourceRenderer | null>(null)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
  const lastInvalidation = useRef(0)
  if (changes && (changes.reset || changes.directories.includes(parent))) lastInvalidation.current = changes.revision
  const invalidation = lastInvalidation.current
  // Preserve content while a watcher reloads the same path; a new selection remounts this component.
  useEffect(() => {
    let active = true
    setFailed(false)
    void client.invoke<FileContent>("file", { path, epoch, tabKey }).then(result => {
      if (active && result.kind === "missing") { onMissing(path); return }
      if (active) setFile(previous => previous?.kind === result.kind && previous.content === result.content && previous.size === result.size ? previous : result)
    }).catch(cause => { if (active) { setFailed(true); setFile(null); onError(cause) } })
    return () => { active = false }
  }, [client, epoch, path, tabKey, invalidation, refresh, refreshToken, onError, onMissing])
  const markdown = /\.(md|markdown|mdown|mkd)$/iu.test(path)
  useEffect(() => {
    if (file?.kind !== "text" || !markdown || source || Renderer) return
    let active = true
    void import("./rich_content.js").then(module => { if (active) setRenderer(() => module.RichContent) })
      .catch(cause => { if (active) { setFailed(true); onError(cause) } })
    return () => { active = false }
  }, [file?.kind, onError, markdown, source, Renderer])
  useEffect(() => {
    if (file?.kind !== "text" || markdown && !source || SourceRenderer) return
    let active = true
    void import("./source_content.js").then(module => { if (active) setSourceRenderer(() => module.SourceContent) })
      .catch(cause => { if (active) { setFailed(true); onError(cause) } })
    return () => { active = false }
  }, [file?.kind, onError, markdown, source, SourceRenderer])
  const loading = !failed && (!file || file.kind === "text" &&
    (markdown && !source ? !Renderer : !SourceRenderer))
  return <section className="of-view" data-view-id="open-file.content">
    <FileSpinner active={loading}/>
    {failed ? <div className="of-retry" role="status">
      <p>Không thể hoàn thành thao tác</p>
      <button type="button" onClick={() => setRefresh(value => value + 1)}>Thử lại</button>
    </div> :
      !file ? null :
      file.kind !== "text" ? <p className={file.kind === "binary" ? "of-unavailable" : "of-hint"} role="status">{file.kind === "binary" ? "File nhị phân không hỗ trợ xem văn bản." : "File lớn hơn 2 MiB. Không tải để tránh treo giao diện."}</p> :
      <div className={`of-document${markdown && !source ? "" : " of-document--source"}`} data-no-i18n>
        {markdown && !source ? Renderer ? <Renderer path={path} content={file.content ?? ""} markdown onNavigate={onNavigate}/> : null :
          SourceRenderer ? <SourceRenderer path={path} content={file.content ?? ""} wrap={wordWrap} onToggleWrap={onToggleWordWrap}/> : null}
      </div>}
  </section>
}
