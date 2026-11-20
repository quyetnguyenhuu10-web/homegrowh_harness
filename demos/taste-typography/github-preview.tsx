// Resolve ReactDOM beside the Git plugin's own React copy. Importing from the
// demo root would bundle two React dispatchers and make hooks fail at runtime.
import { createRoot } from "../../plugins/github/node_modules/react-dom/client.js";
import { GitHubChanges } from "../../plugins/github/src/index.js";
import type { ExplorerClient, ExplorerEntry, GitChangeScope, GitChangedFile } from "../../plugins/github/src/explorer/types.js";

// The real GitHubChanges React component receives a demo-owned, read-only
// ExplorerClient. No filesystem, Git command or Host IPC is ever invoked.
const base = "D:\\homegrowh_harness";
const files: GitChangedFile[] = [
  { path: base + "\\package\\chat-workspace\\src\\presentation\\navigation\\styles.css", status: "modified", binary: false, additions: 14, deletions: 5 },
  { path: base + "\\package\\chat-workspace\\src\\presentation\\chat_container\\theme.css", status: "modified", binary: false, additions: 9, deletions: 4 },
  { path: base + "\\host\\desktop\\src\\extension_tabs.css", status: "modified", binary: false, additions: 6, deletions: 2 },
];
const pathParts = (path: string) => path.replaceAll("/", "\\").split("\\").filter(Boolean);
const tree = (folder: string): ExplorerEntry[] => {
  const folderParts = pathParts(folder);
  const children = new Map<string, ExplorerEntry>();
  for (const file of files) {
    const parts = pathParts(file.path);
    if (parts.slice(0, folderParts.length).join("/").toLowerCase() !== folderParts.join("/").toLowerCase()) continue;
    const suffix = parts.slice(folderParts.length);
    if (!suffix.length) continue;
    const name = suffix[0];
    children.set(name, { name, path: folder + "\\" + name,
      type: suffix.length === 1 ? "file" : "directory" });
  }
  return [...children.values()].sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1);
};
const patch = (path: string) => `diff --git a/${path.split("\\").at(-1)} b/${path.split("\\").at(-1)}\n--- a/example.css\n+++ b/example.css\n@@ -1,3 +1,3 @@\n .role-title {\n-  font-size: 13px;\n-  color: #a5a5a5;\n+  font-size: 14px;\n+  color: #ededed;\n }\n`;
const explorer: ExplorerClient = {
  async root() { return { name: "homegrowh_harness", path: base }; },
  async comparisonRefs() { return { branch: "main", refs: ["main", "develop"], defaultRef: "main" }; },
  async commits() { return [{ hash: "abc123456789", subject: "Refine typography roles", date: "2026-10-31" }]; },
  async branchDirectory(path) { return { path, children: tree(path) }; },
  async readBranchFile(path) { return { path, kind: "file", content: "/* Demo source — read-only */" }; },
  async changes(scope: GitChangeScope) { return { branch: "main", base: "main", scope, files, additions: 29, deletions: 11, countsReady: true }; },
  async readChangeDiff(path) { return { path, kind: "diff", patch: patch(path) }; },
  async loadDirectory(path) { return { path, children: tree(path) }; },
  async loadStats(path, requested) { return { path, status: "ready", requested, changes: files.filter(f => requested.includes(f.path)) }; },
  async readFileDiff(path) { return { path, kind: "diff", patch: patch(path) }; },
  async releaseDirectory() { /* No resources retained by demo. */ },
  onDirectoryChanged() { return () => {}; },
};

createRoot(document.getElementById("root")!).render(<GitHubChanges explorer={explorer}/>);
