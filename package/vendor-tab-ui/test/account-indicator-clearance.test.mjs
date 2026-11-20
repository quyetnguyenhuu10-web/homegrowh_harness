import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = relative => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const react = read("../src/vendor_tabs.public.tsx");
const css = read("../src/vendor_tabs.css");
const native = read("../../chat-workspace/src/ui/native_chat_ui.ts");

test("avatar leaves an unobstructed track for React and native quota rings", () => {
  assert.match(css, /\.hh-vendor-account-indicator__avatar\s*\{[^}]*width:\s*20px;\s*height:\s*20px/);
  assert.match(native, /\.hh-native-account-avatar\s*\{[^}]*width:20px;height:20px/);
  assert.match(react, /cx="16" cy="16" r="13\.4"/);
  assert.match(native, /const circle = \{ cx: "16", cy: "16", r: "13\.4" \}/);
  const upper = "M 4.8 9.014 A 13.2 13.2 0 0 1 27.2 9.014";
  const lower = "M 28.9 13.2 A 13.2 13.2 0 1 1 3.1 13.2";
  for (const arc of [upper, lower]) {
    assert.equal(react.split(arc).length - 1, 2, "React track and progress use the same path");
    assert.ok(native.includes(arc), "native path matches React");
  }
  const avatarRadius = 20 / 2;
  const strokeHalf = 2.5 / 2;
  assert.ok(13.2 - strokeHalf > avatarRadius, "two-arc stroke clears avatar");
  assert.ok(13.4 - strokeHalf > avatarRadius, "single-circle stroke clears avatar");
});

test("all twelve animated dots remain clear of the avatar at maximum animation radius", () => {
  assert.match(react, /13\.4 \* Math\.sin\(index \* Math\.PI \/ 6\)/);
  assert.match(react, /13\.4 \* Math\.cos\(index \* Math\.PI \/ 6\)/);
  assert.match(native, /13\.4 \* Math\.sin\(angle\)/);
  assert.match(native, /13\.4 \* Math\.cos\(angle\)/);
  assert.match(css, /45%\s*\{opacity:1;r:1\.8px\}/);
  assert.match(native, /45%\s*\{opacity:1;r:1\.8px\}/);
  assert.ok(13.4 - 1.8 > 10, "the animated dot cannot be occluded by the avatar");
  assert.ok(13.4 + 1.8 < 16, "the animated dot fits within the 32px SVG viewport");
});

test("avatar and both quota arcs share the exact SVG center", () => {
  // Both independent surfaces use one 32x32 coordinate system with center 16,16.
  assert.match(css, /\.hh-vendor-account-indicator__avatar\s*\{[^}]*position:\s*absolute;\s*top:\s*50%;\s*left:\s*50%;\s*transform:\s*translate\(-50%,\s*-50%\)/);
  assert.match(native, /\.hh-native-account-avatar\s*\{position:absolute;top:50%;left:50%;transform:translate\(-50%,-50%\)/);
  assert.match(css, /\.hh-vendor-account-indicator__dots\s*\{[^}]*transform-box:\s*view-box;\s*transform-origin:\s*50% 50%/);
  assert.match(native, /\.hh-native-account-dots\s*\{transform-box:view-box;transform-origin:50% 50%/);
  const centerY = (leftX, y, radius) => y + Math.sqrt(radius * radius - (16 - leftX) ** 2);
  assert.ok(Math.abs(centerY(4.8, 9.014, 13.2) - 16) < 0.005,
    "upper arc center must equal avatar center");
  assert.ok(Math.abs(centerY(3.1, 13.2, 13.2) - 16) < 0.005,
    "lower arc center must equal avatar center");
});
