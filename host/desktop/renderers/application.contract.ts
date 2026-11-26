import type { DesktopRequest, Result, HostEvent } from "@hh/desktop-protocol/types"
export type ApplicationTab = "home" | "mcp" | "personalization"
export type ApplicationRequest = Extract<DesktopRequest, { method: "mcp_list" | "mcp_create" | "mcp_connect" | "get_ui_preferences" | "set_ui_preferences" }>
export type ApplicationEvent = Extract<HostEvent, { type: "mcp_catalog" | "ui_preferences_changed" }> | { type: "activate" } | { type: "deactivate" } | { type: "resync" }
export type ApplicationBridge = {
  request(request: ApplicationRequest): Promise<Result>
  font(request: { action: "list" | "read" | "upload" | "remove"; id?: string; name?: string; bytes?: ArrayBuffer }): Promise<Result>
  subscribe(listener: (event: ApplicationEvent) => void): () => void
  copyText(text: string): Promise<Result<true>>
  homeState(listener: (state: HomePresentation) => void): () => void
  newChat(): Promise<Result<true>>
}
export type HomePresentation = { title: string; navigationOpen: boolean; locale: "vi" | "en" }
declare global { interface Window { hhApplication: ApplicationBridge } }
