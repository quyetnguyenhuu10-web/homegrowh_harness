import { unlink } from "node:fs/promises";

// This build used to emit a leaf executable that imported the Public tool
// dispatcher. The actual Public dispatcher now owns the process entrypoint.
// tsc does not prune outputs for deleted source files, so prevent an older
// executable from leaking into an incremental release without copying/aliasing
// any source or executable into a different deployment path.
const obsolete = ["tool_host.js", "tool_host.js.map", "tool_host.d.ts", "tool_host.d.ts.map"];

for (const filename of obsolete) {
  const target = new URL(`../dist/src/_runtime/${filename}`, import.meta.url);
  try {
    await unlink(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
