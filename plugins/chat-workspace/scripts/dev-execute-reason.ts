import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import { servePreview } from "./preview-server.shared_leaf.ts"

/** SDK-only local preview: no Chat backend, no Session and no tool execution. */
const repo = resolve(import.meta.dirname, "../../..")
const application = resolve(repo, "plugins/chat-workspace")
const commonGitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
  cwd: repo, encoding: "utf8",
}).trim()
const originalCheckout = dirname(commonGitDir)
const candidates = [repo, originalCheckout]

function firstExisting(relative: string) {
  const found = candidates.map(root => resolve(root, relative)).find(existsSync)
  if (!found) throw Error(`Demo prerequisite is missing: ${relative}. Install/build the SDK, or use an existing main checkout.`)
  return found
}

const sdkEntry = firstExisting("package/chat-ui-react/dist/presentation/index.js")
const sdk = resolve(sdkEntry, "../../..")
const toolStatusEntry = firstExisting("lib/tool-status/dist/tool_status.public.js")
const toolStatusRules = firstExisting("lib/tool-status/dist/tool_status.json")
const manifest = JSON.parse(readFileSync(resolve(sdk, "package.json"), "utf8")) as {
  exports: Record<string, string | { import?: string }>
}
const launcherManifest = firstExisting("plugins/chat-workspace/node_modules/esbuild/package.json")
const launcher = resolve(launcherManifest, "../../..")
const require = createRequire(resolve(launcher, "package.json"))
const { build } = require("esbuild") as typeof import("esbuild")
const peer = (name: string) => require.resolve(name)
const peers: Record<string, string> = {
  react: peer("react"),
  "react/jsx-runtime": peer("react/jsx-runtime"),
  "react/jsx-dev-runtime": peer("react/jsx-dev-runtime"),
  "react/compiler-runtime": peer("react/compiler-runtime"),
  "react-dom": peer("react-dom"),
  "react-dom/client": peer("react-dom/client"),
  "react-dom/server": peer("react-dom/server.browser"),
}

const result = await build({
  entryPoints: [resolve(repo, "tests/desktop-renderer/demo/execute-reason/main.tsx")],
  outdir: resolve(application, "dist/execute-reason-demo"),
  bundle: true, format: "esm", platform: "browser", target: "chrome130",
  splitting: false, minify: false, jsx: "automatic", metafile: true,
  assetNames: "assets/[name]-[hash]", loader: {
    ".svg": "file", ".png": "file", ".woff": "file", ".woff2": "file", ".ttf": "file",
  },
  plugins: [{
    name: "published-sdk-and-single-react-peer",
    setup(builder) {
      builder.onResolve({ filter: /^@hh\/chat-ui-react(?:\/.*)?$/ }, ({ path: name }) => {
        const key = name === "@hh/chat-ui-react" ? "." : "." + name.slice("@hh/chat-ui-react".length)
        const entry = manifest.exports[key]
        const target = typeof entry === "string" ? entry : entry?.import
        if (!target?.startsWith("./dist/"))
          throw Error("The demo may only use published Chat UI SDK exports: " + name)
        const path = resolve(sdk, target)
        if (!existsSync(path)) throw Error("Published Chat UI SDK artifact is missing: " + path)
        return { path }
      })
      builder.onResolve({ filter: /^@hh\/tool-status(?:\/.*)?$/ }, ({ path: name }) => {
        if (name === "@hh/tool-status") return { path: toolStatusEntry }
        if (name === "@hh/tool-status/tool_status.json") return { path: toolStatusRules }
        throw Error("Unsupported Tool Status SDK export: " + name)
      })
      builder.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, ({ path }) =>
        peers[path] ? { path: peers[path] } : undefined)
    },
  }],
})

const output = resolve(application, "dist/execute-reason-demo")
const js = Object.entries(result.metafile.outputs).find(([name, meta]) =>
  name.endsWith("main.js") && meta.entryPoint)
if (!js) throw Error("Reason tree demo JavaScript bundle is missing")
const css = Object.keys(result.metafile.outputs).find(name => name.endsWith("main.css"))
let html = await readFile(resolve(repo, "tests/desktop-renderer/demo/execute-reason/index.html"), "utf8")
html = html.replace("./main.tsx", `./${basename(js[0])}`)
if (css) html = html.replace("</head>", `<link rel="stylesheet" href="./${basename(css)}"></head>`)
await mkdir(output, { recursive: true })
await writeFile(resolve(output, "index.html"), html)

if (process.argv.includes("--build-only")) {
  console.log("Chat UI SDK Execute reason demo built:", output)
} else {
  const portArg = process.argv.find(arg => arg.startsWith("--port="))
  const port = portArg ? Number(portArg.slice("--port=".length)) : 4182
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid local preview port")
  console.log("Chat UI SDK Execute reason demo:", await servePreview(output, port))
}
