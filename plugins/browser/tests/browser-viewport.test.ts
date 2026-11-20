import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../../..");
// The repository's renderer test environment supplies a DOM; no additional
// Browser runtime imports, Host production code or Host CSS are required.
const { Window } = createRequire(resolve(root, "host/desktop/package.json"))("happy-dom") as {
  Window: new () => Window & { Event: typeof Event; CustomEvent: typeof CustomEvent;
    happyDOM: { close(): Promise<void> } };
};

test("Browser viewport tracks a clipped panel's real horizontal/vertical space and restores on expansion", async () => {
  const win = new Window();
  const doc = win.document;
  const scripts: Array<{ mount(ctx: { runtimeId: string }): () => void }> = [];
  (win as unknown as { hostViewRegistry: { register(spec: typeof scripts[number]): void } })
    .hostViewRegistry = { register(spec) { scripts.push(spec); } };
  doc.body.innerHTML = '<div id="clip" style="overflow:hidden"><div id="sliding">' +
    '<section id="hh-extension-view"></section></div></div>';
  const clip = doc.getElementById("clip")!;
  const sliding = doc.getElementById("sliding")!;
  const outlet = doc.getElementById("hh-extension-view")!;
  type Rect = { left: number; right: number; top: number; bottom: number;
    width: number; height: number };
  const rect = (left: number, top: number, width: number, height: number): Rect =>
    ({ left, right: left + width, top, bottom: top + height, width, height });
  let visible = rect(270, 50, 260, 450);
  Object.defineProperty(clip, "getBoundingClientRect", { value: () => visible });
  Object.defineProperty(sliding, "getBoundingClientRect", {
    value: () => rect(100, 0, 430, 600),
  });
  Object.defineProperty(outlet, "getBoundingClientRect", {
    value: () => rect(100, 0, 430, 600),
  });
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  win.requestAnimationFrame = callback => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  };
  win.cancelAnimationFrame = id => { frames.delete(id); };
  const flush = () => {
    for (const [id, callback] of frames) {
      frames.delete(id);
      callback(0);
    }
  };
  const source = readFileSync(resolve(root, "plugins/browser/src/panel/embedded.ts"), "utf8");
  new Function("window", "document", stripTypeScriptTypes(source, { mode: "transform" }))(win, doc);
  const dispose = scripts[0]!.mount({ runtimeId: "hh-extension-view" });
  try {
    const browser = doc.querySelector<HTMLElement>(".hh-browser")!;
    assert.equal(browser.style.left, "170px");
    assert.equal(browser.style.top, "50px");
    assert.equal(browser.style.width, "260px");
    assert.equal(browser.style.height, "450px");

    visible = rect(350, 80, 180, 400);
    win.dispatchEvent(new win.Event("resize"));
    flush();
    assert.equal(browser.style.left, "250px");
    assert.equal(browser.style.top, "80px");
    assert.equal(browser.style.width, "180px");
    assert.equal(browser.style.height, "400px");

    visible = rect(100, 0, 430, 600);
    win.dispatchEvent(new win.Event("resize"));
    flush();
    assert.equal(browser.style.left, "0px");
    assert.equal(browser.style.width, "430px");
    assert.equal(browser.style.height, "600px");

    const css = readFileSync(resolve(root, "plugins/browser/src/panel/embedded.css"), "utf8");
    assert.match(css, /\.hh-browser-guest\s*\{[^}]*max-width:100%/);
    // Electron's internal iframe needs the webview's native flex layout.
    assert.match(css, /\.hh-browser-guest\s*\{[^}]*display:flex/);
    assert.match(css, /\.hh-browser-recent,\.hh-browser-suggestions\s*\{[^}]*scrollbar-width:thin/);
    assert.match(css, /\.hh-browser-start-input\s*\{[^}]*box-sizing:border-box/);
  } finally {
    dispose();
    win.dispatchEvent(new win.Event("resize"));
    assert.equal(frames.size, 0);
    await win.happyDOM.close();
  }
});

test("Browser styles actual webview scrollbars through Electron on document ready", async () => {
  const win = new Window();
  const doc = win.document;
  const scripts: Array<{ mount(ctx: { runtimeId: string }): () => void }> = [];
  (win as unknown as { hostViewRegistry: { register(spec: typeof scripts[number]): void } })
    .hostViewRegistry = { register(spec) { scripts.push(spec); } };
  doc.body.innerHTML = '<section id="hh-extension-view"></section>';
  const nativeCreate = doc.createElement.bind(doc);
  const inserted: string[] = [];
  let guestURL = "https://example.com/";
  doc.createElement = ((tag: string) => {
    const element = nativeCreate(tag);
    if (tag.toLowerCase() === "webview") {
      Object.assign(element, {
        canGoBack: () => false, canGoForward: () => false,
        getURL: () => guestURL,
        insertCSS: async (css: string) => { inserted.push(css); return "style-key"; },
      });
    }
    return element;
  }) as typeof doc.createElement;
  const source = readFileSync(resolve(root, "plugins/browser/src/panel/embedded.ts"), "utf8");
  new Function("window", "document", stripTypeScriptTypes(source, { mode: "transform" }))(win, doc);
  const dispose = scripts[0]!.mount({ runtimeId: "hh-extension-view" });
  try {
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-command", { detail: {
      extensionId: "browser", tabKey: 123, action: "open", query: "https://example.com",
    } }));
    const guest = doc.querySelector("webview")!;
    guest.dispatchEvent(new win.Event("dom-ready"));
    assert.equal(inserted.length, 1);
    assert.match(inserted[0]!, /scrollbar-width: thin/);
    assert.match(inserted[0]!, /rgba\(255,255,255,\.16\)/);
    assert.match(inserted[0]!, /::-webkit-scrollbar/);
    guest.dispatchEvent(new win.Event("dom-ready"));
    assert.equal(inserted.length, 2); // A reloaded document receives its CSS again.
    assert.doesNotMatch(inserted[1]!, /ytd-watch-flexy/);
    guestURL = "https://www.youtube.com/watch?v=test";
    guest.dispatchEvent(new win.Event("dom-ready"));
    assert.match(inserted[2]!, /@media \(max-width: 700px\)/);
    assert.match(inserted[2]!, /:not\(\[is-two-columns_\]\) #primary\.ytd-watch-flexy/);
    assert.match(inserted[2]!, /min-width: 0 !important/);
    assert.doesNotMatch(inserted[2]!, /overflow-x:\s*hidden/);
    guestURL = "https://youtube.com.example.org/";
    guest.dispatchEvent(new win.Event("dom-ready"));
    assert.doesNotMatch(inserted[3]!, /ytd-watch-flexy/);
  } finally {
    dispose();
    await win.happyDOM.close();
  }
});
