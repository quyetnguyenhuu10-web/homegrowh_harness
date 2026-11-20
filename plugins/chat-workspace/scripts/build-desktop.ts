// Compatibility entrypoint for the Node-only Desktop renderer build.
import { build, transform } from "esbuild"
import { browserReactPeers } from "./react-peers.shared_leaf.ts"
import { buildDesktopRenderer } from "./desktop_renderer.shared_leaf.ts"

await buildDesktopRenderer({ build, transform, browserReactPeers })
