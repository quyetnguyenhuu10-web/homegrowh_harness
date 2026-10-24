# Third-party source acknowledgements

The Homegrowh Web Bridge reads publicly authored ChatGPT text through an
independent implementation of a read-only browser adapter. Parts of the
canonical Markdown compatibility and DIL fallback-decoding approach in
`extension/terminal-main.js` were adapted from Chat On Steroids:

- Source: https://github.com/totec448-spec/chat-on-steroids
- File consulted: `extension/fiber.js`
- Reference commit: `a43524976cbf1764aff848001d0484fba21fe006`

The complete upstream `extension/chatgpt-dom.js` (including the original
`insertPrompt`, `send`, and page-owned send acceptance checks) is now also
vendored from the pinned MIT-licensed upstream as
`extension/vendor/chat-on-steroids-dom.js`. Its source is the same repository
and exact pinned commit above. Homegrowh applies a narrowly scoped
no-timeout override to `send()`: the default `acceptanceTimeoutMs` is now
`null`, and the readiness timer is installed only when an explicit positive
timeout is passed. All upstream composer, Send, ownership, and receipt checks
otherwise remain unchanged. SHA-256 of the modified vendored source:
`516d7b05c16cd5b5cef80ba7a553a8707cef6e3b6a2c43af531a4253920c669f`.
The original upstream variable `CLF_DOM` is used directly by Homegrowh's
content script for sending, while Homegrowh's own DOM adapter remains in place
for assistant-output capture.

The owned two-phase send checkpoint and HANDOFF/RESUME transaction use an
independently authored adaptation of the MIT-licensed CoS protocol and design:
`extension/content.js` (native Send authorization), `extension/background.js`
(durable browser receipt outbox), `src/main/session/continuation.ts`
(not-attempted / attempted-unresolved / dispatched-unresolved / sent) and
`src/main/session/handoff-prompt.ts` (marked source/destination prompts).
Homegrowh keeps its own backend, markers, Session V2 execution authority,
and extension permissions; these are not copies of CoS's Electron/session
runtime. Upstream: https://github.com/totec448-spec/chat-on-steroids .

Copyright (c) 2026 Chat On Steroids contributors.

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
