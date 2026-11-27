// Build inputs only, not a runtime catalog or privilege declaration.
// Extension identity, admission and capabilities belong exclusively to Rust.
export const extensionBuildDirectories = Object.freeze([
  "camera", "browser", "github", "open-file", "codex_gateway", "antigravity",
  "native-mcp", "terminal",
]);
