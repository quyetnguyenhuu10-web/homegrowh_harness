import { useCallback, useRef, useState, type CSSProperties } from "react"
import { SplitBar, SPLIT_DEFAULT_RIGHT_WIDTH } from "./split_bar.js"
import { RepositoryTree } from "./explorer/tree.public.js"
import { FileDiffView } from "./diff/diff.public.js"
import type { ExplorerClient } from "./explorer/types.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet for this layout
import "./split_layout.css"

/** Two empty panels; only presentation state and splitter interaction live here. */
export function GitHubSplitLayout({ explorer }: { explorer?: ExplorerClient }) {
  const layout = useRef<HTMLElement>(null)
  const rightWidth = useRef(SPLIT_DEFAULT_RIGHT_WIDTH)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const resize = useCallback((nextRightWidth: number) => {
    if (rightWidth.current === nextRightWidth) return
    rightWidth.current = nextRightWidth
    layout.current?.style.setProperty("--github-explorer-width", `${nextRightWidth}px`)
  }, [])
  return <main ref={layout} className="github-split-layout"
    style={{ "--github-explorer-width": `${rightWidth.current}px` } as CSSProperties}>
    <section className="github-split-pane github-split-pane--left" aria-label="Vùng bên trái">
      {explorer && <FileDiffView explorer={explorer} filePath={selectedFile}/>}
    </section>
    <SplitBar rightWidth={rightWidth.current} onResize={resize}/>
    <section className="github-split-pane github-split-pane--right" aria-label="Vùng bên phải">
      {explorer
        ? <RepositoryTree explorer={explorer} onSelectFile={setSelectedFile}/>
        : <div className="github-explorer-connection-error">Không có kết nối Explorer với Electron.</div>}
    </section>
  </main>
}
