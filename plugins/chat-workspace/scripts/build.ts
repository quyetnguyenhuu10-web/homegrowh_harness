// Compatibility entrypoint for Node 24+; the actual renderer build uses esbuild.
import { buildStandaloneRenderer } from "./standalone_renderer.shared_leaf.ts"
import { browserReactPeers } from "./react-peers.shared_leaf.ts"
import { build } from "esbuild"

await buildStandaloneRenderer({ build, browserReactPeers })
