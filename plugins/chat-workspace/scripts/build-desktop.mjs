// The Host's Node-compatible compiler remains the real desktop build owner.
import { createRequire } from "node:module"
import { browserReactPeers } from "./react-peers.ts"
import { buildDesktopRenderer } from "./desktop_renderer.shared_leaf.ts"

const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))
const { build, transform } = require("esbuild")
await buildDesktopRenderer({ build, transform, browserReactPeers })
