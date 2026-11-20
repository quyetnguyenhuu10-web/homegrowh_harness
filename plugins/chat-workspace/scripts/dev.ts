import { resolve } from "node:path"
import { servePreview } from "./preview-server.shared_leaf.ts"
import { buildStandaloneRenderer } from "./standalone_renderer.shared_leaf.ts"
import { browserReactPeers } from "./react-peers.shared_leaf.ts"
import { build } from "esbuild"

await buildStandaloneRenderer({ build, browserReactPeers })
const root = resolve(import.meta.dirname, "..")
console.log("Preview:", await servePreview(resolve(root, "dist"), 3092))
