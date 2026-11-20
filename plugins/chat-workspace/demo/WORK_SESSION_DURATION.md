# Web demo · Work session duration

This isolated **Chat React UI SDK** preview reproduces the conversation layout
without calling the real model, native Session, TerminalRun, filesystem, or
database. It is **not** a change to production Session/status behavior.

## Run

From the repository root:

```powershell
npm --prefix plugins/chat-workspace run build:ui-sdk
npm --prefix plugins/chat-workspace run dev
```

Open **http://127.0.0.1:3092/?demo=work-duration** in a local browser.

The standalone preview server listens on loopback only and serves the compiled
`plugins/chat-workspace/dist` assets. It is separate from Desktop.

## Demonstrated lifecycle

1. The demo automatically creates a user row and its **first AI reply row**;
   the latter starts the clock, not the click on Send.
2. One genuine SDK **read** tool row enters running/completed state.
3. The SDK's existing **retry** row shows reconnecting/completed (toggleable).
   The old shared activity text stays blank; there is no duplicate "Thử lại".
4. One genuine SDK **TerminalRun** row enters running/completed state, without
   launching a real process.
5. The SDK reply row streams three cumulative content updates.
6. At simulated native EOF, `sessionEndedAtMs` is supplied and the label
   becomes precise, with no approximation word.

The straight, 1px divider and duration caption live in a **demo-only portal**
inside the SDK's existing transcript scroll pane. The application still owns
exactly **one** SDK render buffer and one ChatContainer.
Both the divider and the duration row start at the exact assistant-content
left edge provided by the SDK transcript padding. During a run, the row
starts with the supplied `BouncingBall.svg` icon, followed by the caption.
The caption uses the default ChatContainer assistant text font family, size,
weight, and line height. The SVG is an independent animated image, preserving
all original SMIL begin/end ID references without React-generated IDs.

The isolated preview strings are localized through the SDK's own active locale:

| State | Vietnamese | English |
|---|---|---|
| Running | `Đang làm việc trong khoảng Ns` | `Working for about Ns` |
| Finished with native timestamp | `Đã làm việc trong Ns` | `Worked for Ns` |

Duration display grows with the largest non-zero unit:
`45s` → `2p 5s` → `1h 2p 5s` → `1d 1h 2p 5s`.
Smaller units always remain visible, including zero values (for example
`1h 0p 0s`), in either locale.

Use **Chạy lại** to replay, **Kết thúc native** to force simulated EOF, or
toggle VI/EN. While the simulated Session is active, the SDK Composer displays
its real **Pause** and **Stop** controls. In this demo those only control the
local animation.

The four older generic statuses — *Đang gọi mô hình*, *Đang suy nghĩ*,
*Đang dùng công cụ* and *Thử lại* — are not published in this demo. The distinct
SDK thinking/tool/retry rows remain fully functional.

## Check

```powershell
cd plugins/chat-workspace
npm run typecheck
bun test test/work-session-timer-demo.test.ts
node scripts/build.mjs
node test/work-session-timer.browser.cjs
```

The browser test uses actual Electron Chromium. It verifies the first live
caption, separately rendered retry/read/TerminalRun/streaming reply rows,
the final precise caption and locale switch. It also produces two local PNG
screenshots under `plugins/chat-workspace/.test-artifacts/` for visual review.
