/** Source-compatible builder API; the actual SDK/React resolver is shared
 * with every independent preview and production build entrypoint. */
export {
  resolveWorkspaceChatUiSdk, browserReactAliases, browserReactPeers,
} from "./react-peers.shared_leaf.ts"
