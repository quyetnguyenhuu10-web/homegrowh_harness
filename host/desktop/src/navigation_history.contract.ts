/** The navigation cursor owns only these two fields. The wire protocol's
 * DesktopNavigationLocation is structurally assignable at the Host boundary. */
export type NavigationLocation = {
  view: "home" | "mcp" | "personalization"
  conversationId: string
}
