// Node build entrypoint and local preview share the same canonical operation.
import { buildStandaloneRenderer } from "./standalone_renderer.shared_leaf.ts"
import { createRequire } from "node:module"
import { browserReactPeers } from "./react-peers.ts"

const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))
const { build } = require("esbuild")
await buildStandaloneRenderer({ build, browserReactPeers })
