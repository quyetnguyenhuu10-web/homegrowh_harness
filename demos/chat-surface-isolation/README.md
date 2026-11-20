# Chat Surface Render Isolation — two independent heavy Electron demos

Two standalone Electron demo **windows** with the same chat markup, 900 rows per chat,
3 concurrently mounted chats, 140ms periodic React updates, and intentionally severe synthetic
CPU work. **Neither app connects to real Chat Workspace, model, session, or filesystem tools.**
These are architectural reproduction/interaction demos, **not production benchmarks**.

## Run (Windows, repository dependencies already installed)

```powershell
cd D:\homegrowh_harness\demos\chat-surface-isolation
node build.mjs
node launch.mjs both
```

Or run independently:

```powershell
node launch.mjs current
node launch.mjs isolated
```

Alternative: `npm run build`, `npm run current`, `npm run isolated`,
and `npm run both`. Each entry starts a **separate process and native desktop window**.
There is no HTTP server or port. Close each window to stop its workload.

## Demo A: Shared React Portal

- Window title: `DEMO A | Shared React Portal`.
- One `BrowserWindow` renderer, one React root, three `createPortal(ChatPane)` calls
  into separately positioned Host slots.
- All three heavy chats share the same browser main thread/event loop as the Host.
- The invisible Gemini pane stays **mounted and busy** while Codex is active.

## Demo B: Native WebContentsView isolation

- Window title: `DEMO B | Separate WebContentsView`.
- A Host React root contains **no ChatPane** at all.
- Three real Electron `WebContentsView` children each load a separate file/document,
  React root, sandboxed renderer, and ephemeral partition. They share **nothing**
  from the Host React tree. Their actual OS renderer PIDs are listed in the sidebar.
- The Host watches the true DOM slot rectangles with `ResizeObserver`, `getBoundingClientRect`,
  and `requestAnimationFrame`, sends bounded coordinates through preload/IPC, and the
  Electron main process updates `WebContentsView.setBounds` and `setVisible`.
- The hidden Gemini renderer remains alive and executes load in the background.
- On pane resize, the native view follows the changing Host-provided rectangle.

## Compare

1. Put both windows side by side, ideally at the same approximate size.
2. Both start at stress level **3/4**; the slider runs from 0 (idle) to 4 (overload).
   Level 3 blocks each pane up to 78ms every 140ms. Level 4 blocks each
   pane 115ms every 140ms. In A, all three share one event loop, so their
   combined synchronous work exceeds the timer interval by more than 2x.
3. Compare **Host FPS**, **worst frame**, and **event-loop timer delay**.
4. Try typing in the Composer, switching Codex/Gemini, dragging the vertical
   separator, toggling the right panel, and pressing **Thử phản hồi UI**.
5. Increase stress to level **4/4** to force near-unusable Host UI in A;
   press **F9** in either window to emergency-stop synthetic CPU work.
   Level 4 auto-resets after 30 seconds. On machines with fewer CPU cores,
   both can slow down at maximum due to machine-wide resource contention.
6. The new Host Frame Clock bar is driven by Host JavaScript rAF, so it visibly
   stutters when the Host event loop gets blocked, unlike a CSS-only animation.

The workload deliberately blocks *each ChatPane's* JS event loop. In A those
blocks are on the Host event loop. In B only the **individual child renderer**
is blocked; the Host loop should remain more responsive, subject to overall CPU,
memory, and GPU contention.

### Important limitations

- Electron's `WebContentsView` is native content above the Host's DOM: ordinary
  CSS `z-index`, `border-radius`, and clipping cannot constrain it. Bounds must be
  calculated by the Host; real overlays would require additional occlusion/layer
  and focus work. This demo uses rectangular inner slots.
- Isolated views use more processes/memory and require a separate event bridge
  for real chat/session state.
- `BrowserWindow.capturePage()` may only capture the Host document, omitting
  native child views; the smoke script separately captures `view-codex.png` and
  `view-claude.png`.
- The FPS counter is meaningful only when windows are actually visible.
  Smoke mode hides windows so its captured FPS value is not a benchmark.

## Smoke check

```powershell
& ..\..\host\desktop\node_modules\electron\dist\electron.exe .\main.cjs --mode=isolated --smoke
```

Check `artifacts/` for screenshots and verify that the reported PIDs for Host,
Codex, Gemini, and Claude are distinct. Source and compiled assets are entirely
inside `demos/chat-surface-isolation`; the production app is unchanged.
