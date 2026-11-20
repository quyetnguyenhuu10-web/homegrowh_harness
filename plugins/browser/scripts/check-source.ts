import { resolve } from "node:path";
import { checkSource } from "./check-source.shared_leaf.ts";
export { checkSource };

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await checkSource();
  console.log("Browser: TypeScript-only source check passed");
}
