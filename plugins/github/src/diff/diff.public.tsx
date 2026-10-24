import { File, PatchDiff, type BaseDiffOptions, type FileOptions } from "@pierre/diffs/react"
import { useEffect, useState } from "react"
import type { ExplorerClient, ExplorerFileView, GitLineStats } from "../explorer/types.js"
import { resolveVscodeIconsTreeIcon } from "../explorer/fileIcons/vscodeIcons.js"
// oxlint-disable-next-line import/no-unassigned-import -- Diff presentation styling
import "./diff.css"

const options = {
  theme: "pierre-dark-vibrant",
  themeType: "dark",
  diffStyle: "unified",
  diffIndicators: "bars",
  disableFileHeader: true,
  overflow: "scroll",
  hunkSeparators: "line-info-basic",
  expandUnchanged: false,
  lineDiffType: "word-alt",
} satisfies BaseDiffOptions

const fileOptions = {
  theme: "pierre-dark-vibrant",
  themeType: "dark",
  disableFileHeader: true,
  overflow: "scroll",
} satisfies FileOptions<undefined>

/** Use the same pulse and palette as the app startup skeleton. */
function FileDiffSkeleton() {
  return <div className="github-diff-skeleton" role="status" aria-label="Đang mở file" aria-busy="true">
    {Array.from({ length: 16 }, (_, row) =>
      <div className="github-diff-skeleton-row" key={row} aria-hidden="true">
        <span className="github-diff-skeleton-gutter"/>
        <span className="github-diff-skeleton-line"/>
      </div>)}
  </div>
}

export function FileDiffView({ explorer, filePath, readDiff, lineStats, refreshToken, loading = false }: {
  explorer: ExplorerClient
  filePath: string | null
  readDiff?: (path: string) => Promise<ExplorerFileView | {path: string; kind: "binary"}>
  lineStats?: GitLineStats
  refreshToken?: number
  loading?: boolean
}) {
  const [loaded, setLoaded] = useState<{
    path: string
    data?: ExplorerFileView | {path: string; kind: "binary"}
    error?: string
  } | null>(null)

  useEffect(() => {
    let active = true
    if (filePath === null) return () => { active = false }
    // Keep the already rendered diff on screen during a realtime refresh.
    // The skeleton is only for a newly selected file.
    setLoaded(previous => previous?.path === filePath ? previous : { path: filePath })
    void (async () => {
      try {
        const result = await (readDiff ? readDiff(filePath) : explorer.readFileDiff(filePath))
        if (active) setLoaded(previous => {
          const before = previous?.data
          const unchanged = previous?.path === filePath && before?.kind === result.kind &&
            (result.kind === "diff"
              ? before?.kind === "diff" && before.patch === result.patch
              : result.kind === "file"
                ? before?.kind === "file" && before.content === result.content
                : before?.kind === "binary")
          return unchanged && !previous.error ? previous : { path: filePath, data: result }
        })
      } catch (reason) {
        if (active) setLoaded({
          path: filePath,
          error: reason instanceof Error ? reason.message : String(reason),
        })
      }
    })()
    return () => { active = false }
  }, [explorer, filePath, readDiff, refreshToken])

  // A new selection must show its skeleton on the *first render*, not wait
  // for useEffect to clear the previous file's content after painting.
  const current = loaded?.path === filePath ? loaded : null
  const data = current?.data
  const error = current?.error
  const name = filePath?.split(/[\\/]/u).at(-1) ?? ""
  return <div className="github-diff-view" aria-label="Nội dung diff của file">
    {filePath && <header className="github-diff-header" title={filePath}>
      <img src={resolveVscodeIconsTreeIcon(name, false, false)} alt="" aria-hidden="true" draggable={false}/>
      <span className="github-diff-name">{name}</span>
      {lineStats && <span className="github-diff-header-stats" aria-label="Thống kê thay đổi">
        <span className="github-diff-add">+{lineStats.additions.toLocaleString("en-US")}</span>
        <span className="github-diff-delete">-{lineStats.deletions.toLocaleString("en-US")}</span>
      </span>}
      {data?.kind === "file" && !lineStats &&
        <span className="github-diff-unchanged">Không có thay đổi Git</span>}
    </header>}
    <div className="github-diff-content">
      {error && <div className="github-diff-error" role="alert">{error}</div>}
      {data?.kind === "binary" && <div className="github-diff-binary">Binary file not shown</div>}
      {data?.kind === "diff" && !data.patch.trim() &&
        <div className="github-diff-binary">No changes in this comparison</div>}
      {(loading && !filePath || filePath && !data && !error) && <FileDiffSkeleton/>}
      {data?.kind === "diff" && data.patch.trim() && <PatchDiff key={filePath} className="github-diff-code"
        patch={data.patch} options={options} disableWorkerPool/>}
      {data?.kind === "file" && <File key={filePath} className="github-diff-code"
        file={{ name: data.path, contents: data.content }} options={fileOptions} disableWorkerPool/>}
    </div>
  </div>
}
