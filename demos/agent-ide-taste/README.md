# Homegrowh Agent Workbench - Taste preview

Run the isolated demo at **http://127.0.0.1:8788/**.

```powershell
cd D:\homegrowh_harness\demos\agent-ide-taste
bun build.mjs
node verify.mjs
node server.mjs
```

## One-way integration

Production source and CSS **flow into this demo only**. Build output is confined to `demos/agent-ide-taste/dist`; the real Electron Host, Session and production plugin processes are not invoked, and no production files are modified.

- Left: real Chat Workspace React renderer and original CSS; demo-owned bridge supplies synthetic sessions. At laptop widths Agent opens as an overlay. At desktop widths its session navigation can be toggled in the embedded preview.
- Middle: a real-code, **read-only** source viewer of six explicitly allowlisted files. Tab navigation, Ctrl+P to search/open, copy path, resizable Agent split and a demo-only Output log. No editing or terminal execution.
- Right: real `GitHubChanges` plugin component, with read-only dummy `ExplorerClient`; original Browser plugin UI with a no-network stand-in for Electron's WebView. The demo stacks Git's tree above diff for a narrow panel.
- Header: repository context and switchable Original/Taste typography tokens (font-size and text colour) that apply to original Chat Workspace and plugin frames, without editing their CSS.

## Reference design decisions

Uses the product/workspace conventions of the [VS Code UX guidelines](https://code.visualstudio.com/api/ux-guidelines/overview), the coding-agent split and tool context of [Continue](https://github.com/continuedev/continue), and `../taste-typography/vendor/taste-skill/skills/taste-skill/references/app-screens.md`.

The IDE has clear tasks (agent conversations, source editing context, Git review), flat dark surfaces, color primarily on code/status, compact controls and visible focus. No fake KPI widgets, marketing sections or decorative gradients.

The old preview at port 8787 remains separate. This version runs on **8788** to avoid any collision or file overwrite.
