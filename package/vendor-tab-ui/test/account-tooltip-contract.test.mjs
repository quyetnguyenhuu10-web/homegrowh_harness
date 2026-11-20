import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = path => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const css = read("../src/vendor_tabs.css");
const native = read("../../chat-workspace/src/ui/native_chat_ui.ts");

test("account quota hover uses pointer rather than help cursor in both pill surfaces", () => {
  assert.match(css, /\.hh-vendor-account-indicator__hit\s*\{[^}]*cursor:pointer/);
  assert.match(native, /\.hh-native-account-hit\s*\{[^}]*cursor:pointer/);
  assert.doesNotMatch(css, /cursor:\s*help/);
  assert.doesNotMatch(native, /cursor:\s*help/);
});

test("native pill relies on CSS tooltip, without duplicate browser title tooltip", () => {
  assert.doesNotMatch(native, /(?:brand|button|item\.button)\.title\s*=/);
  assert.match(native, /brand\.dataset\.tooltip\s*=/);
  assert.match(native, /item\.button\.dataset\.tooltip\s*=/);
  assert.match(native, /item\.button\.removeAttribute\("title"\)/);
  assert.match(native, /content:attr\(data-quota-tooltip\)/);
  assert.match(css, /content:\s*attr\(data-quota-tooltip\)/);
});

