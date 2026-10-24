import { contextBridge, ipcRenderer } from "electron"
import type { ExplorerClient, ExplorerDirectory, ExplorerRoot, ExplorerDirectoryStats, ExplorerFileView, GitComparisonRefs, GitChangeSet, GitChangeScope, GitCommit } from "../src/explorer/types.js"

const explorer: ExplorerClient = {
  root: (): Promise<ExplorerRoot | null> => ipcRenderer.invoke("github:root"),
  comparisonRefs: (): Promise<GitComparisonRefs> => ipcRenderer.invoke("github:comparison-refs"),
  commits: (base?: string): Promise<GitCommit[]> => ipcRenderer.invoke("github:commits", base),
  branchDirectory: (path: string, ref: string): Promise<ExplorerDirectory> =>
    ipcRenderer.invoke("github:branch-directory", path, ref),
  readBranchFile: (path: string, ref: string): Promise<ExplorerFileView> =>
    ipcRenderer.invoke("github:branch-file", path, ref),
  changes: (scope: GitChangeScope, base?: string, commit?: string, withStats?: boolean): Promise<GitChangeSet> =>
    ipcRenderer.invoke("github:changes", scope, base, commit, withStats),
  readChangeDiff: (path: string, scope: GitChangeScope, base?: string,
    commit?: string, previousPath?: string): Promise<ExplorerFileView> =>
    ipcRenderer.invoke("github:change-diff", path, scope, base, commit, previousPath),
  loadDirectory: (path: string): Promise<ExplorerDirectory> => ipcRenderer.invoke("github:directory", path),
  loadStats: (path: string, files: string[]): Promise<ExplorerDirectoryStats> =>
    ipcRenderer.invoke("github:directory-stats", path, files),
  readFileDiff: (path: string): Promise<ExplorerFileView> => ipcRenderer.invoke("github:file-diff", path),
  releaseDirectory: (path: string): Promise<void> => ipcRenderer.invoke("github:release-directory", path),
  onDirectoryChanged(listener: (directory: string | null) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, directory: string | null): void => {
      listener(directory)
    }
    ipcRenderer.on("github:directory-changed", handler)
    return () => { ipcRenderer.removeListener("github:directory-changed", handler) }
  },
}

contextBridge.exposeInMainWorld("githubExplorer", explorer)
