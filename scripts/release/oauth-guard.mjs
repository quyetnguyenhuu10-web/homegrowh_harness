import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The OAuth client is provisioned at runtime. A stale compiled bundle must
// not silently reintroduce the previously removed Google OAuth constants.
export async function assertReleaseOAuthClean(appRoot) {
  for (const relative of ["plugins/antigravity/src/auth.ts", "plugins/antigravity/dist/index.js"]) {
    const source = await readFile(join(appRoot, relative), "utf8");
    if (/GOCSPX-[A-Za-z0-9_-]{12,}|[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com/.test(source))
      throw new Error("Hardcoded OAuth configuration in release artifact: " + relative + "; rebuild Antigravity.");
  }
}
