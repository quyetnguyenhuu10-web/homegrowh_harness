/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { ScrollBoxRenderable } from "@opentui/core";
import { ChatView } from "../src/chat-view.js";
import { ChatWorkspace } from "../src/stream/workspace.js";
import type { ChatApi } from "../src/chat-api.js";

test("renderer shows only Thinking status during reasoning delta and reveals reasoning on snapshot", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const chat = { workspace, cancel: async () => {} } as unknown as ChatApi;
  const failures: unknown[] = [];
  const ui = await testRender(() => <ChatView chat={chat} report={error => failures.push(error)} />, { width: 100, height: 16 });
  try {
    workspace.handleEvent({ kind: "event", sequence: 1, timestamp_ms: 1, source: "provider", type: "data", level: 2,
      references: [{ type: "stream_id", value: "one" }],
      data: { phase: "request", raw: '{"choices":[{"delta":{"reasoning_content":"first live token"}}]}' } });
    await ui.renderOnce();
    expect(ui.captureCharFrame()).not.toContain("first live token");
    expect(ui.captureCharFrame()).toContain("Thinking");
    workspace.handleEvent({ kind: "event", sequence: 2, timestamp_ms: 2, source: "provider", type: "reasoning_snapshot", level: 2,
      references: [{ type: "stream_id", value: "one" }], data: { phase: "request", reasoning: "first live token" } });
    await ui.renderOnce();
    expect(ui.captureCharFrame()).toContain("first live token");
    expect(ui.captureCharFrame()).toContain("Replying");
    expect(failures).toEqual([]);
  } finally { ui.renderer.destroy(); }
});

test("first overflow stays pinned to the render-buffer end", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const chat = { workspace, cancel: async () => {} } as unknown as ChatApi;
  const ui = await testRender(() => <ChatView chat={chat} report={() => {}} />, { width: 80, height: 10 });
  try {
    for (let index = 0; index < 12; index += 1) {
      workspace.receiveUser({
        kind: "event", sequence: index + 1, timestamp_ms: index + 1,
        source: "host_cli", type: "user_message", level: 2,
        references: [{ type: "conversation_id", value: "c" }],
        data: { content: `message ${index} ${"x".repeat(80)}` },
      });
    }
    await ui.renderOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
    await ui.renderOnce();
    const scroll = ui.renderer.root.findDescendantById("chat-scroll");
    expect(scroll).toBeInstanceOf(ScrollBoxRenderable);
    const box = scroll as ScrollBoxRenderable;
    expect(box.scrollHeight).toBeGreaterThan(box.viewport.getLayoutNode().getComputedLayout().height);
    expect(box.stickyScroll).toBe(true);
    expect(box.scrollTop).toBeGreaterThan(0);
    expect(box.scrollTop + box.viewport.getLayoutNode().getComputedLayout().height).toBeGreaterThanOrEqual(box.scrollHeight);
  } finally { ui.renderer.destroy(); }
});

test("manual scroll away from bottom disables follow until the viewport returns to bottom", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const chat = { workspace, cancel: async () => {} } as unknown as ChatApi;
  const ui = await testRender(() => <ChatView chat={chat} report={() => {}} />, { width: 80, height: 10 });
  const append = (index: number) => workspace.receiveUser({
    kind: "event", sequence: index + 1, timestamp_ms: index + 1,
    source: "host_cli", type: "user_message", level: 2,
    references: [{ type: "conversation_id", value: "c" }],
    data: { content: `message ${index} ${"x".repeat(80)}` },
  });
  try {
    for (let index = 0; index < 10; index += 1) append(index);
    await ui.renderOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
    await ui.renderOnce();

    const scroll = ui.renderer.root.findDescendantById("chat-scroll") as ScrollBoxRenderable;
    const height = () => scroll.viewport.getLayoutNode().getComputedLayout().height;
    const bottom = () => Math.max(0, scroll.scrollHeight - height());

    expect(scroll.scrollTop).toBe(bottom());

    scroll.scrollTop = Math.max(0, bottom() - 3);
    const manualTop = scroll.scrollTop;
    append(10);
    await ui.renderOnce();
    expect(scroll.scrollTop).toBe(manualTop);

    scroll.scrollTop = bottom();
    append(11);
    await ui.renderOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
    await ui.renderOnce();
    expect(scroll.scrollTop).toBe(bottom());
  } finally { ui.renderer.destroy(); }
});

test("finishing a Session clears status without shrinking scroll content", async () => {
  const workspace = new ChatWorkspace(async () => ({ events: [], has_older: false, has_newer: false }));
  const chat = { workspace, cancel: async () => {} } as unknown as ChatApi;
  const ui = await testRender(() => <ChatView chat={chat} report={() => {}} />, { width: 80, height: 10 });
  try {
    for (let index = 0; index < 8; index += 1) {
      workspace.receiveUser({
        kind: "event", sequence: index + 1, timestamp_ms: index + 1,
        source: "host_cli", type: "user_message", level: 2,
        references: [{ type: "conversation_id", value: "c" }],
        data: { content: `message ${index} ${"x".repeat(80)}` },
      });
    }
    workspace.handleEvent({
      kind: "event", sequence: 20, timestamp_ms: 20, source: "provider", type: "data", level: 2,
      references: [{ type: "stream_id", value: "one" }],
      data: { phase: "request", raw: '{"choices":[{"delta":{"content":"reply"}}]}' },
    });
    await ui.renderOnce();
    const scroll = ui.renderer.root.findDescendantById("chat-scroll") as ScrollBoxRenderable;
    const beforeHeight = scroll.scrollHeight;
    const beforeTop = scroll.scrollTop;
    expect(ui.captureCharFrame()).toContain("Replying");

    await workspace.finish();
    await ui.renderOnce();

    expect(ui.captureCharFrame()).not.toContain("Replying");
    expect(scroll.scrollHeight).toBe(beforeHeight);
    expect(scroll.scrollTop).toBe(beforeTop);
  } finally { ui.renderer.destroy(); }
});
