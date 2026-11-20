import type { ClientStateOptions, ClientRenderBuffer, NavigationPort, ActivityPort, UsagePort } from "@hh/chat-client/types"
import { MAX_RENDER_ROWS } from "../paging_limits.shared_leaf.js"

/** A state implementation owns the viewport size contract, but not the UI,
 * protocol, or client SDK modules. The Public application injects all of
 * those independent owners when creating a viewport. */
export function assembleDesktopUiState<B extends ClientRenderBuffer,
  N extends NavigationPort, A extends ActivityPort, U extends UsagePort, R>(ports: {
    createClientState(options: ClientStateOptions<B, N, A, U>): R
    createRenderBuffer(): B
    navigation: N
    activity: A
    contextUsage: U
    isRow: ClientStateOptions<B, N, A, U>["isRow"]
    error: NonNullable<ClientStateOptions<B, N, A, U>["error"]>
  }): R {
  return ports.createClientState({
    createRenderBuffer: ports.createRenderBuffer,
    navigation: ports.navigation,
    activity: ports.activity,
    contextUsage: ports.contextUsage,
    isRow: ports.isRow,
    maxRenderRows: MAX_RENDER_ROWS,
    error: ports.error,
  })
}
