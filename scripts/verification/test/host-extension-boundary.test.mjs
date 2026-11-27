import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkOwnership } from "../../architecture/check_ownership.mjs";

function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-host-extension-"));
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  try { fn(root, write); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const [label, statement] of [
  ["static import", s => `import { api } from '${s}';`],
  ["type-only import", s => `import type { API } from '${s}';`],
  ["re-export", s => `export * from '${s}';`],
  ["dynamic import", s => `export const load = () => import('${s}');`],
  ["require", s => `const api = require('${s}');`],
  ["import type expression", s => `export type API = import('${s}').API;`],
  ["template import", s => 'export const load = () => import(`' + s + '`);'],
  ["constant concatenation", s => `export const load = () => import('${s.slice(0, 3)}' + '${s.slice(3)}');`],
]) {
  test(`ownership blocks ${label} between Host and extension in both directions`, () => fixture((root, write) => {
    write("host/desktop/src/main.mts", statement("../../../plugins/probe/src/api.js"));
    write("plugins/probe/src/main.cts", statement("../../../host/desktop/src/api.js"));
    assert.deepEqual(checkOwnership(root).violations.map(v => v.code).sort(),
      ["EXTENSION_IMPORTS_HOST", "HOST_IMPORTS_EXTENSION"]);
  }));
}

test("public package aliases and private subpaths do not bypass Host/extension isolation", () => fixture((root, write) => {
  write("plugins/probe/package.json", JSON.stringify({ name: "@hh/probe", exports: "./src/index.ts" }));
  write("host/desktop/package.json", JSON.stringify({ name: "@hh/host", exports: "./src/index.ts" }));
  write("host/desktop/src/main.ts", 'import "@hh/probe"; export * from "@hh/probe/src/private.js";');
  write("plugins/probe/src/main.ts", 'import type { API } from "@hh/host";');
  assert.deepEqual(checkOwnership(root).violations.map(v => v.code).sort(),
    ["EXTENSION_IMPORTS_HOST", "HOST_IMPORTS_EXTENSION", "HOST_IMPORTS_EXTENSION"]);
}));

test("integration test directories cannot exempt Host/extension imports", () => fixture((root, write) => {
  write("host/desktop/test/wire.test.ts", 'import "../../../plugins/probe/src/api.js";');
  write("plugins/probe/tests/wire.test.ts", 'import "../../../host/desktop/src/api.js";');
  assert.deepEqual(checkOwnership(root).violations.map(v => v.code).sort(),
    ["EXTENSION_IMPORTS_HOST", "HOST_IMPORTS_EXTENSION"]);
}));

test("C++ includes also respect Host/extension isolation", () => fixture((root, write) => {
  write("host/native/main.cpp", '#include "../../plugins/probe/api.h"\n');
  write("plugins/probe/main.cpp", '#include "../../host/native/api.h"\n');
  assert.deepEqual(checkOwnership(root).violations.map(v => v.code).sort(),
    ["EXTENSION_IMPORTS_HOST", "HOST_IMPORTS_EXTENSION"]);
}));

test("both sides may consume neutral public protocol and API packages", () => fixture((root, write) => {
  write("package/desktop_protocol/package.json", JSON.stringify({ name: "@hh/desktop-protocol" }));
  const source = 'import type { Request } from "@hh/desktop-protocol"; import type { HHError } from "@hh/error-contract";';
  write("host/desktop/src/main.ts", source);
  write("plugins/probe/src/main.ts", source);
  write("host/desktop/src/local.ts", 'import "./main.js";');
  write("plugins/probe/src/local.ts", 'import "./main.js";');
  assert.deepEqual(checkOwnership(root).violations, []);
}));
