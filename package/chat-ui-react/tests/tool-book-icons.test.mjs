import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readSource = readFileSync(new URL("../dist/presentation/tools/read/render_read.js", import.meta.url), "utf8");
const editSource = readFileSync(new URL("../dist/presentation/tools/edit/render_edit.js", import.meta.url), "utf8");

test("production Read ships the supplied BookOpen3 SVG and no old tool icon", () => {
  assert.ok(readSource.includes("book-open-3"));
  assert.ok(readSource.includes("m11.5 23.5l-9-5v-17l9 5l9-5v17z"));
  assert.ok(readSource.includes("M2.5 4.227L.5 3.5v17l11 3l11-3v-17l-2 .727m-9 2.273v17"));
  assert.ok(!readSource.includes('icon: "book-open"'));
});

test("production Edit ships the supplied animated Pencil SVG and keeps disclosure", () => {
  assert.ok(editSource.includes("pencil-animated"));
  assert.ok(editSource.includes('attributeName: "stroke-dashoffset"') ||
    editSource.includes('attributeName="stroke-dashoffset"'));
  assert.ok(editSource.includes("M3 21l2 -6l11 -11"));
  assert.ok(editSource.includes("M15 5l4 4"));
  assert.ok(editSource.includes("EditDiffBubble"));
});
