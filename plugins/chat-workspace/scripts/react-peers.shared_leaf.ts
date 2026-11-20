import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

/** @shared-leaf-reason: Production renderer and independent preview builders
 * use the same SDK export resolution and one React peer identity. This source
 * is their canonical build-time resolver, not a secondary bundler.
 * @shared-leaf-alternatives: Reimplementing path or peer alias rules in a dev
 * launcher risks bundling a stale SDK or two React instances. */

const sdkManifestUrl = new URL("../../../package/chat-ui-react/package.json", import.meta.url)
const sdkManifest = JSON.parse(readFileSync(sdkManifestUrl, "utf8")) as {
  exports: Record<string, string | { import?: string }>
}
/** File: dependencies are installed copies, not links on Windows. Consuming
 * the installed SDK silently rebundles the version from the last npm install,
 * even after a fresh SDK build succeeds. Resolve ONLY the SDK's published
 * export map, but use the just-built dist of this workspace for browser builds.
 * No source files, private paths or undocumented subpath imports are exposed.
 */
export function resolveWorkspaceChatUiSdk(specifier: string): string {
  const prefix = "@hh/chat-ui-react"
  if (specifier !== prefix && !specifier.startsWith(prefix + "/"))
    throw Error("Not a Chat UI SDK package import: " + specifier)
  const key = specifier === prefix ? "." : "." + specifier.slice(prefix.length)
  const exported = sdkManifest.exports[key]
  const target = typeof exported === "string" ? exported : exported?.import
  if (!target?.startsWith("./dist/"))
    throw Error("Chat UI SDK has no published runtime export for " + specifier)
  const absolute = fileURLToPath(new URL(target, sdkManifestUrl))
  if (!existsSync(absolute))
    throw Error("Chat UI SDK artifact is missing (build the SDK first): " + absolute)
  return absolute
}
/** Linked SDK/composition roots may each have a React peer installed. The
 * application browser bundle must use exactly the consumer's React instance.
 * Enumerate subpaths: aliasing just `react` to index.js breaks jsx-runtime.
 * This ESM module resolves peers from its owning application package, the
 * same location formerly used by a package.json-scoped CommonJS resolver. */
export const browserReactAliases = {
  react: fileURLToPath(import.meta.resolve("react")),
  "react/jsx-runtime": fileURLToPath(import.meta.resolve("react/jsx-runtime")),
  "react/jsx-dev-runtime": fileURLToPath(import.meta.resolve("react/jsx-dev-runtime")),
  "react/compiler-runtime": fileURLToPath(import.meta.resolve("react/compiler-runtime")),
  "react-dom": fileURLToPath(import.meta.resolve("react-dom")),
  "react-dom/client": fileURLToPath(import.meta.resolve("react-dom/client")),
  "react-dom/server": fileURLToPath(import.meta.resolve("react-dom/server.browser")),
}

// A standard esbuild plugin keeps one React peer and the current SDK's
// published dist exports in each browser entry. No runtime-specific bundler.
export const browserReactPeers = {
  name: "chat-workspace-react-peers",
  setup(build: { onResolve: (options: { filter: RegExp }, callback: (args: { path: string }) => { path: string } | undefined) => void }) {
    build.onResolve({ filter: /^@hh\/chat-ui-react(?:\/.*)?$/ }, args =>
      ({ path: resolveWorkspaceChatUiSdk(args.path) }))
    build.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => {
      const path = browserReactAliases[args.path as keyof typeof browserReactAliases]
      return path ? { path } : undefined
    })
  },
}
