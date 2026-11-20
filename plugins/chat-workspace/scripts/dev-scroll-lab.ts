import { resolve } from "node:path"
import { servePreview } from "./preview-server.shared_leaf.ts"

const dist = resolve(import.meta.dirname, "../dist")
console.log("4,000-row scroll lab:", (await servePreview(dist, 3097)) + "?demo=scroll-stress")
