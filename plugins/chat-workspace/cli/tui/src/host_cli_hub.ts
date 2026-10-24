/** Compatibility entrypoint: ownership and orchestration live in host_cli_hub.public.ts. */
export {
  applyHostRenderChange, createTuiHubRuntime, parseTuiInit,
  parseTuiContext,
} from "./host_cli_hub.public.js"
export type { TuiBootstrapInit, TuiHubConnection, TuiHubRuntime } from "./host_cli_hub.types.js"
