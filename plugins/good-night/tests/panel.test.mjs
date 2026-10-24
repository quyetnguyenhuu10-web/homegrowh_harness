import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

class Element {
  textContent = ""; disabled = false; value = "25"; listeners = {}; attrs = {}; children = [];
  style = {}; classes = new Set();
  classList = { add: name => this.classes.add(name), remove: name => this.classes.delete(name),
    toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
  append(child) { this.children.push(child); }
  remove() { this.removed = true; }
  setAttribute(name, value) { this.attrs[name] = value; }
  addEventListener(event, listener) { this.listeners[event] = listener; }
  querySelector(selector) { return this.elements[selector]; }
  set innerHTML(value) {
    this.html = value; this.elements = {};
    for (const cls of ["gn-stars", "gn-play", "gn-volume", "gn-timer", "gn-status", "gn-motion", "gn-volume-value", "gn-background-audio"])
      this.elements["." + cls] = new Element();
    this.elements[".gn-timer"].value = "15";
    this.elements[".gn-background-audio"].checked = true;
  }
}
async function harness({ reduced = false, resumeError = null } = {}) {
  let registration, now = 1000;
  const contexts = [], timers = new Map(), root = new Element();
  let counter = 0;
  const createTimer = fn => { timers.set(++counter, fn); return counter; };
  const document = { hidden: false, listeners: {}, createElement: () => new Element(), getElementById: () => root,
    addEventListener(event, fn) { this.listeners[event] = fn; },
    removeEventListener(event) { delete this.listeners[event]; } };
  class Audio {
    state = "suspended"; currentTime = 0; destination = {}; oscillators = [];
    constructor() { contexts.push(this); }
    async resume() { if (resumeError) throw resumeError; this.state = "running"; }
    async close() { this.state = "closed"; }
    createGain() { return { connect() {}, disconnect() {}, gain: { value: 0, setValueAtTime() {},
      linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {} } }; }
    createOscillator() { const node = { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} };
      this.oscillators.push(node); return node; }
  }
  runInNewContext(await readFile(new URL("../src/panel/embedded.js", import.meta.url), "utf8"), {
    document, window: { AudioContext: Audio, matchMedia: () => ({ matches: reduced }),
      hostViewRegistry: { register(entry) { registration = entry; } } },
    setTimeout: fn => { const id = createTimer(() => { timers.delete(id); fn(); }); return id; }, setInterval: createTimer,
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id), Date: { now: () => now },
  });
  const dispose = registration.mount({ runtimeId: "test" });
  const panel = root.children[0];
  return { registration, panel, dispose, contexts, timers, document,
    advance(ms) { now += ms; for (const fn of [...timers.values()]) fn(); } };
}
const settle = () => new Promise(done => setImmediate(done));

test("mount is silent, stars rendered, reduced motion respected; play/stop cleans audio and timers", async () => {
  const h = await harness({ reduced: true });
  assert.equal(h.registration.switchLifecycle, "retain");
  assert.equal(h.contexts.length, 0); assert.equal(h.timers.size, 0);
  assert.equal(h.panel.elements[".gn-stars"].children.length, 38);
  assert.ok(h.panel.classes.has("gn-paused"));
  const play = h.panel.elements[".gn-play"];
  play.listeners.click(); await settle();
  assert.equal(h.contexts.length, 1); assert.equal(h.contexts[0].oscillators.length, 15);
  assert.equal(play.attrs["aria-pressed"], "true"); assert.equal(h.timers.size, 2);
  play.listeners.click(); await settle();
  assert.equal(h.contexts[0].state, "closed"); assert.equal(h.timers.size, 0);
  assert.equal(play.attrs["aria-pressed"], "false"); h.dispose();
  assert.equal(h.document.listeners.visibilitychange, undefined); assert.ok(h.panel.removed);
});

test("timer expiry stops audio; background opt-out stops on hiding; dispose during resume is safe", async () => {
  const h = await harness();
  h.panel.elements[".gn-timer"].value = "5";
  h.panel.elements[".gn-play"].listeners.click(); await settle();
  h.advance(300001); await settle();
  assert.equal(h.contexts[0].state, "closed"); assert.equal(h.timers.size, 0);
  h.panel.elements[".gn-play"].listeners.click(); await settle();
  h.panel.elements[".gn-background-audio"].checked = false;
  h.document.hidden = true; h.document.listeners.visibilitychange(); await settle();
  assert.equal(h.contexts[1].state, "closed"); assert.equal(h.timers.size, 0); h.dispose();
  const pending = await harness(); pending.panel.elements[".gn-play"].listeners.click(); pending.dispose(); await settle();
  assert.equal(pending.contexts[0].state, "closed"); assert.equal(pending.contexts[0].oscillators.length, 0);
  assert.equal(pending.timers.size, 0);
});

test("background audio survives hiding/restoring; opt-out applies immediately; dispose still releases it", async () => {
  const h = await harness();
  const play = h.panel.elements[".gn-play"];
  play.listeners.click(); await settle();
  h.document.hidden = true; h.document.listeners.visibilitychange(); await settle();
  assert.equal(h.contexts[0].state, "running"); assert.equal(h.contexts.length, 1);
  assert.equal(play.attrs["aria-pressed"], "true"); assert.equal(h.timers.size, 2);
  assert.ok(h.panel.classes.has("gn-hidden"));
  h.document.hidden = false; h.document.listeners.visibilitychange(); await settle();
  assert.equal(h.contexts.length, 1); assert.equal(h.contexts[0].state, "running");
  assert.ok(!h.panel.classes.has("gn-hidden"));
  h.document.hidden = true; h.document.listeners.visibilitychange();
  const background = h.panel.elements[".gn-background-audio"];
  background.checked = false; background.listeners.change(); await settle();
  assert.equal(h.contexts[0].state, "closed"); assert.equal(h.timers.size, 0);
  background.checked = true; background.listeners.change();
  assert.equal(h.contexts.length, 1, "enabling background never autoplays");
  play.listeners.click(); await settle();
  h.dispose(); await settle();
  assert.equal(h.contexts[1].state, "closed"); assert.equal(h.timers.size, 0);
});

test("sleep timer still expires while background playback is enabled and document is hidden", async () => {
  const h = await harness();
  h.panel.elements[".gn-timer"].value = "5";
  h.panel.elements[".gn-play"].listeners.click(); await settle();
  h.document.hidden = true; h.document.listeners.visibilitychange();
  h.advance(300001); await settle();
  assert.equal(h.contexts[0].state, "closed"); assert.equal(h.timers.size, 0); h.dispose();
});

test("audio failure is visible, retry remains enabled and there are no surviving timers", async () => {
  const h = await harness({ resumeError: new Error("audio unavailable") });
  h.panel.elements[".gn-play"].listeners.click(); await settle();
  assert.match(h.panel.elements[".gn-status"].textContent, /audio unavailable/);
  assert.equal(h.panel.elements[".gn-play"].disabled, false);
  assert.equal(h.contexts[0].state, "closed"); assert.equal(h.timers.size, 0); h.dispose();
});
