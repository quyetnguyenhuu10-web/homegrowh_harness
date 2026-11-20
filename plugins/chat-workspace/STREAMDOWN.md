# Chat Workspace: Streamdown renderer

Chat Workspace renders all assistant reply rows (live and persisted) with Streamdown 2.7.
Both stages use its streaming Markdown block layout; only actively streaming
text is faded using FlowToken's `ft-fadeIn` keyframes (400ms, ease-out),
driven by Streamdown's incremental word animation markers. No FlowToken
`AnimatedMarkdown` parser is mounted and no renderer swap occurs on completion.
Backend, Session V2, database snapshots, renderer buffers, and user-message bubbles
are not part of this integration.

## md_ai visual compatibility

The renderer now brings over `D:\md_ai`'s code header typography, Cascadia
Mono code typography, `slack-dark` Shiki theme and exact language-name table
(including `C++`, `C#`, `TypeScript`, `PowerShell`, `Mermaid`, and aliases).
`md_ai_code_language.ts` is the shared presentation lookup; the lightweight
header adapter changes only native header labels, not the Streamdown code
controls. No decorative CSS-drawn Code2 icon is injected. Because the `md_ai`
code surface `#101010` would disappear into this transcript's same-colour
background, the body retains Harness's contrasting `#191919` surface. The
adapter is mounted only for replies containing code fences or indented
code and skips mutation sweeps when only the code body changes.

Mermaid and code use the *same* header/body surfaces. The duplicate border,
outer padding, miniature button card, and nested diagram body card have no
visible frames. Mermaid's existing async loading, pan/zoom, download,
fullscreen and clipboard control logic stays owned by Streamdown.

The `md_ai_decorations.ts` rehype transforms also preserve six-digit HEX colour
swatches and source links with `#L12-L20` ranges, after Streamdown sanitizes
model HTML. Code fences and link labels are not colour decorated, and no
model-provided HTML is evaluated. Unlike md_ai's separate Presentation worker,
we keep the existing Streamdown streaming block diff, lazy Shiki token cache,
KaTeX, CJK, Recharts, official responsive tables, and Host-owned clipboard.
Production renderer changes are built by `bun scripts/build-desktop.ts`; no
Session or storage migration is involved.

## Supported LLM content

- CommonMark and GitHub-flavoured Markdown: headings, lists, task lists, tables,
  links, images, blockquotes, and fenced code
- Incomplete Markdown while tokens are streaming, word fade, and settled snapshots
- KaTeX using `$inline$`, `$$display$$`, `\\(inline\\)` and `\\[display\\]`
- Shiki code syntax highlighting with copy / download actions
- Mermaid diagrams using `mermaid` fences and strict, neutral-grey theme
- CJK tokenization and responsive Markdown tables with copy / download / fullscreen
- Interactive Recharts bar / line / area / pie graphs from a `chart` or
  `recharts` code fence containing strict JSON

Example:

```chart
{
  "type": "bar",
  "title": "Doanh thu theo quý",
  "xKey": "quarter",
  "series": [
    { "dataKey": "revenue", "name": "Doanh thu" },
    { "dataKey": "cost", "name": "Chi phí" }
  ],
  "data": [
    { "quarter": "Q1", "revenue": 120, "cost": 80 },
    { "quarter": "Q2", "revenue": 155, "cost": 90 },
    { "quarter": "Q3", "revenue": 175, "cost": 115 }
  ]
}
```

For a single series, `"yKey": "value"` can replace the `series` array.
Pie charts use the first series. All values must be finite numbers; data
rows are limited to 200, series to 6, and the raw JSON fence to 75 KB.
Invalid JSON is shown as text, not executed.

## Frontend files

- `package/chat-workspace/src/presentation/chat_container/streamdown_renderer.tsx`
- `package/chat-workspace/src/presentation/chat_container/streamdown_chart.tsx`
- `plugins/chat-workspace/src/streamdown.tailwind.css` (official Tailwind source declarations and theme tokens)
- `package/chat-workspace/src/presentation/chat_container/streamdown.generated.css` (generated official Tailwind utilities)

The Chat Workspace compiles native Streamdown component class names using
Tailwind v4, without preflight/base reset (the Host owns its global reset).
Small Chat Workspace theme overrides remove nested visual frames and align
code/table controls with the existing 14px interface font and 36px tool header.
Native shadcn-style color variables inherit the neutral greys of Chat Workspace.
External links and untrusted HTML keep Streamdown's built-in safety behaviour.

The Chat Workspace theme only removes the redundant outer card styling of
Streamdown's code/table blocks: visible anatomy is header with native controls
plus scrolling body. Both use the existing Chat Workspace font/size tokens.
The transcript's instant wheel handler yields to Streamdown code/table body
scrollers. The native Streamdown copy controls use the already-confirmed Host
clipboard IPC (plain text), preserve upstream check/reset feedback, and surface
failures through the Chat Workspace error banner. Native fullscreen table is
portaled to the owning Chat Container, below the Chat header and above the composer,
with an accessible close button and Escape key support. Download buttons
retain Streamdown's native browser Blob/download behavior.

Desktop renderer builds are staged in a temporary folder; pre-existing
`dist/desktop/index.html` and content-addressed chunks remain available while
Bun compiles and only complete output is published, with index.html last.

## Build and focused tests

Install using `npm ci` in `plugins/chat-workspace` (a package-lock.json exists).
Run `bun scripts/build-desktop.ts` to rebuild only the desktop UI renderer,
and `bun scripts/build.ts` for the standalone renderer. Both use the existing
Bun bundler; both compile Tailwind CSS first. No backend build is needed.

```powershell
cd D:\homegrowh_harness\plugins\chat-workspace
bun test ./test/stream-fade.test.tsx
bun test ./test/streamdown-chart.test.tsx
bun test ./test/markdown.test.tsx
bun scripts/build-desktop.ts
node scripts/check-streamdown-electron.mjs

# Electron smoke verifies real mouseWheel, code/table Copy + 2-second reset,
# code/table download, fullscreen modal open/close and font/color inheritance.
```
