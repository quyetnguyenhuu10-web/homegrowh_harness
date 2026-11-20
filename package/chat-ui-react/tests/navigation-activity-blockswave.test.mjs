import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

test("only busy conversations render the supplied nine-cell BlocksWave SVG", () => {
  // Exercise the real SDK rendering in Bun, which owns bundled stylesheet
  // imports. Multiple concurrent sessions must retain independent SMIL ids.
  const script = `
    import { ConversationNavigation } from "./dist/presentation/navigation/navigation.public.js"
    import { createConversationNavigationState } from "./dist/presentation/navigation/state.public.js"
    import { createElement } from "react"
    import { renderToStaticMarkup } from "react-dom/server"
    const html = renderToStaticMarkup(createElement(ConversationNavigation, {
      items: [{ kind: "repository", path: "D:/work", name: "work", conversations: [
        { kind: "conversation", id: "idle", title: "Idle conversation" },
        { kind: "conversation", id: "busy-one", title: "Running one", running: true },
        { kind: "conversation", id: "busy-two", title: "Running two", running: true },
      ] }],
      state: createConversationNavigationState("idle", "D:/work"),
      requestBuffer: { push() {} },
    }))
    console.log(html)
  `;
  const child = spawnSync("bun", ["-e", script], {
    cwd: resolve(import.meta.dirname, ".."),
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  const html = child.stdout;
  const busyIcons = [...html.matchAll(/class="left-panel__activity-spinner"/g)];
  assert.equal(busyIcons.length, 2);
  assert.ok(busyIcons[0].index > html.indexOf("Running one"));
  assert.ok(busyIcons[1].index > html.indexOf("Running two"));
  assert.ok(!html.slice(html.indexOf("Idle conversation"), html.indexOf("Running one"))
    .includes("left-panel__activity-spinner"));
  const svgs = [...html.matchAll(/<svg class="left-panel__activity-spinner"[^>]*>[\s\S]*?<\/svg>/g)]
    .map(match => match[0]);
  assert.equal(svgs.length, 2);
  for (const svg of svgs) {
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /fill="currentColor"/);
    assert.equal([...svg.matchAll(/<rect\b/g)].length, 9);
    assert.equal([...svg.matchAll(/<animate\b/g)].length, 36);
    assert.match(svg, /values="7\.33;1\.33;7\.33"/);
    assert.match(svg, /aria-label="Đang hoạt động"/);
  }
  const anchors = svgs.map(svg => svg.match(/id="(hh-block-wave-start-[^"]+)"/)?.[1]);
  assert.ok(anchors.every(Boolean));
  assert.notEqual(anchors[0], anchors[1], "Different sessions must have distinct animation anchors");
  const ends = svgs.map(svg => svg.match(/id="(hh-block-wave-end-[^"]+)"/)?.[1]);
  assert.ok(ends.every(Boolean));
  assert.notEqual(ends[0], ends[1]);
  for (let i = 0; i < svgs.length; i++) {
    assert.ok(svgs[i].includes(`begin="0;${ends[i]}.end+0.2s"`));
    assert.ok(svgs[i].includes(`begin="${anchors[i]}.begin+0.4s"`));
  }
});
