import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

// @shared-leaf-reason: Both the independent source-check executable and the
// plugin build must enforce exactly one TypeScript-only source traversal.
// @shared-leaf-alternatives: Duplicating the policy in the build would allow
// discrepancies; importing the executable script runs its CLI entry lifecycle.
/** Browser is a TypeScript-source plugin. JavaScript is generated into dist only. */
export async function checkSource(root = resolve(import.meta.dirname, "..")): Promise<void> {
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (["dist", "node_modules", ".git"].includes(entry.name)) continue;
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
      } else if (file === join(root,"direct-entry.mjs")) {
        // Explicit direct Node process entry, not a generated TS module.
        continue;
      } else if (/\.(?:[cm]?js|jsx|[cm]ts)$/.test(entry.name) && !/\.tsx?$/.test(entry.name)) {
        throw Error("Browser requires TypeScript source (no JS/MJS/CJS/MTS/CTS): " + file);
      }
    }
  }
  await visit(root);
}
