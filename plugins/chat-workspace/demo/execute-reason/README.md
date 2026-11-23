# Execute statusMessage tree · Chat UI SDK demo

Run from the repository:

```powershell
npm --prefix plugins/chat-workspace run demo:execute-reason
```

Open **http://127.0.0.1:4182/**. Optional: use `-- --port=4183` to change the
port or run `npm --prefix plugins/chat-workspace run demo:execute-reason:build`
to produce static assets without listening.

This is a **local SDK demo**, not production Chat. There is no aggregate
statistics, clock or latest-tool header. Mock calls appear one at a time
(first as running, then completed) through Tool Status projection and the actual
SDK tool-row renderer. Use **Phát lại stream** to restart the simulation.
The fixture sends **three Execute parents with two unique statusMessages**; the third
reuses the first statusMessage and its child joins the existing section instead of
creating a duplicate Goal/header/connector. This uses the **same public SDK
`groupExecuteReasonRows`** function as production Chat, rather than a
second copy of the grouping algorithm. Each parent is projected from
`tool_snapshot` by `@hh/tool-status`, each child from `tool_batch_snapshot`
and `tool_batch_result`, then rendered through the same public
`@hh/chat-ui-react/container` `RenderToolRow` as the production
`ChatContainer`. It is mounted under the real `.hh-chat-container`
CSS scope and `.transcript-row--tool` wrapper; bare `renderTool()`
would not reproduce production lifecycle/spacing. Children keep their
original SDK icon and disclosure. Tree connectors are
demo-owned presentation only.

The reason marker is the official [Lucide Goal icon](https://lucide.dev/icons/goal)
(ISC license). It sits on the single vertical rail. The rail stops and
restarts **8px outside the painted stroke boundary** of the 18px SVG, not its
bounding box: the flag tip and bottom target stroke occupy viewBox
y=1..23 after accounting for stroke width. This is demo-only code in
`goal-icon.tsx` and `styles.css`; native SDK tool icons are unchanged.

## Flag-in-the-wind motion preview (demo only)

The comparison panel shows the original **static** Goal next to a lightweight
**fabric simulation**. A spatially delayed travelling wave propagates from a
fixed mast towards the free tip (base period ~**2.65 seconds**). Two gust
frequencies and a smaller secondary wave prevent a rigid, looping vector
morph. Shadow and highlight bands are part of the same moving cloth mesh;
they do not remain painted in place while the outline changes. The mast,
circular target and 18px SVG box never move. Adjacent status markers use
different phases to avoid synchronous fluttering.

Adjust **Sức gió** to compare gentle and stronger deformations, or turn off
**Chuyển động** to restore the exact official static Lucide Goal. The motion
loop stops offscreen, while the tab is hidden, and under
`prefers-reduced-motion: reduce` (which freezes a deterministic shape). This
is demo-local TS/SVG, not production ChatContainer code, and does **not**
modify Native, the SDK, or the running Desktop application.

Fixture data only: no terminal subprocesses, authorization requests, backend,
model calls or writes occur by opening the page. The purpose and allowed scope
of production presentation are documented in
[`docs/EXECUTE_REASON_PRESENTATION_SCOPE.md`](../../../../docs/EXECUTE_REASON_PRESENTATION_SCOPE.md).
The demo is fixture-driven and cannot execute calls; actual
Tool Status projection and SDK group rendering now exist independently of it.

The dev launcher prefers this worktree's built SDK artifact and local React/
esbuild installation. If absent in an isolated worktree, it reuses the
published SDK bundle and dependencies from the corresponding Git common
checkout. This is strictly a build-time fallback for the demo, not a
dependency added to any runtime or application package.
