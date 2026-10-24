import { app, BrowserWindow, ipcMain } from "electron"
import type { FSWatcher } from "node:fs"
import { join } from "node:path"
import { openRepository } from "../src/repository/directory.public.js"
import { watchRepository } from "../src/repository/watch.js"

function repositoryArgument(args: readonly string[]): string | null {
  const index = args.indexOf("--repo")
  if (index < 0) return null
  const value = args[index + 1]
  if (!value || value.startsWith("--")) throw new Error("Expected a directory after --repo")
  return value
}

function createWindow(): void {
  const window = new BrowserWindow({
    title: "GitHub UI Demo",
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 480,
    backgroundColor: "#101010",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
    },
  })
  window.setMenu(null)
  void window.loadFile(join(__dirname, "index.html"))
}

async function main(): Promise<void> {
  const path = repositoryArgument(process.argv)
  const repository = path === null ? null : await openRepository(path)
  ipcMain.handle("github:root", () => repository?.root() ?? null)
  ipcMain.handle("github:directory", (_event, requested: string) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.loadDirectory(requested)
  })
  ipcMain.handle("github:release-directory", (_event, requested: string) => {
    if (!repository) throw new Error("No repository was selected")
    repository.releaseDirectory(requested)
  })
  ipcMain.handle("github:directory-stats", (_event, requested: string, files: string[]) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.loadStats(requested, files)
  })
  ipcMain.handle("github:file-diff", (_event, requested: string) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.readFileDiff(requested)
  })
  ipcMain.handle("github:comparison-refs", () => {
    if (!repository) throw new Error("No repository was selected")
    return repository.comparisonRefs()
  })
  ipcMain.handle("github:commits", (_event, base) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.commits(base)
  })
  ipcMain.handle("github:branch-directory", (_event, requested: string, ref: string) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.branchDirectory(requested, ref)
  })
  ipcMain.handle("github:branch-file", (_event, requested: string, ref: string) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.readBranchFile(requested, ref)
  })
  ipcMain.handle("github:changes", (_event, scope, base, commit, withStats) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.changes(scope, base, commit, withStats)
  })
  ipcMain.handle("github:change-diff", (_event, requested, scope, base, commit, previousPath) => {
    if (!repository) throw new Error("No repository was selected")
    return repository.readChangeDiff(requested, scope, base, commit, previousPath)
  })
  await app.whenReady()
  createWindow()
  let watcher: FSWatcher | undefined
  if (repository) {
    try {
      watcher = watchRepository(repository.root().path, directory => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.webContents.isDestroyed()) {
            window.webContents.send("github:directory-changed", directory)
          }
        }
      }, error => {
        console.error("Repository watcher failed:", error)
      }, repository.gitDirectory())
    } catch (error) {
      console.error("Repository watcher could not start:", error)
    }
  }
  app.on("before-quit", () => { watcher?.close(); repository?.close() })
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

void main().catch(error => {
  console.error("GitHub demo startup failed:", error)
  app.exit(1)
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit()
})
