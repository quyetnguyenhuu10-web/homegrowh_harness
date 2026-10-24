/** Renderer-facing filesystem boundary. Only the demo Electron owner reads disk. */
export type ExplorerEntry = {
  name: string
  path: string
  type: "directory" | "file" | "symlink" | "other"
  git?: GitLineStats
  enumerated?: boolean
  children?: ExplorerEntry[]
}
export type GitLineStats = { additions: number; deletions: number }
export type GitChangeScope = "branch" | "committed" | "uncommitted" | "unstaged" | "staged"
export type GitChangedFile = GitLineStats & {
  path: string
  previousPath?: string
  status: "added" | "modified" | "deleted"
  binary: boolean
}
export type GitChangeSet = {
  branch: string
  base: string | null
  scope: GitChangeScope
  files: GitChangedFile[]
  additions: number
  deletions: number
  countsReady: boolean
}
export type GitComparisonRefs = {
  branch: string
  refs: string[]
  defaultRef: string | null
}
export type GitCommit = {
  hash: string
  subject: string
  date: string
}
export type ExplorerDirectoryStats = {
  path: string
  status: "ready" | "stale"
  requested: string[]
  changes: Array<{ path: string } & GitLineStats>
}

export type ExplorerRoot = {
  name: string
  path: string
}

export type ExplorerDirectory = {
  path: string
  children: ExplorerEntry[]
}
export type ExplorerFileView =
  | { path: string; kind: "diff"; patch: string }
  | { path: string; kind: "file"; content: string }
  | { path: string; kind: "binary" }

export interface ExplorerClient {
  root(): Promise<ExplorerRoot | null>
  comparisonRefs(): Promise<GitComparisonRefs>
  commits(base?: string): Promise<GitCommit[]>
  branchDirectory(path: string, ref: string): Promise<ExplorerDirectory>
  readBranchFile(path: string, ref: string): Promise<ExplorerFileView>
  changes(scope: GitChangeScope, base?: string, commit?: string, withStats?: boolean): Promise<GitChangeSet>
  readChangeDiff(path: string, scope: GitChangeScope, base?: string, commit?: string,
    previousPath?: string): Promise<ExplorerFileView>
  loadDirectory(path: string): Promise<ExplorerDirectory>
  loadStats(path: string, files: string[]): Promise<ExplorerDirectoryStats>
  readFileDiff(path: string): Promise<ExplorerFileView>
  releaseDirectory(path: string): Promise<void>
  onDirectoryChanged(listener: (directory: string | null) => void): () => void
}
