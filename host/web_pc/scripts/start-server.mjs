import { existsSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const backend = resolve(root, "package/chat-workspace-web/dist/main.mjs")
const assets = resolve(root, "host/web_pc/dist/index.html")
const usage = "node host/web_pc/scripts/start-server.mjs [--workspace PATH] [--db-root PATH] [--port PORT] [--lan-ip PRIVATE_IP]"
const args = process.argv.slice(2)
if (args.some(item => item === "--help" || item === "-h")) {
  console.log(usage)
  process.exit(0)
}
if (args.length % 2 !== 0 || args.some((value, index) => index % 2 === 0
  ? !["--workspace", "--db-root", "--port", "--lan-ip", "--conversation", "--runtime", "--mcp-config"].includes(value)
  : !value.trim())) throw Error(`Invalid Web Host arguments. ${usage}`)
const arg = (key) => {
  const index = args.indexOf(key)
  return index < 0 ? undefined : args[index + 1]
}
if (!existsSync(backend) || !existsSync(assets))
  throw Error("Web Host assets/backend missing. Run: npm --prefix host/web_pc run build && npm --prefix host/web_pc run build:server")

Object.assign(process.env, {
  HH_WEB_ROOT: root,
  HH_WEB_MODEL_GRANT: randomBytes(32).toString("hex"),
  HH_WEB_WORKSPACE: resolve(arg("--workspace") ?? process.env.HH_WEB_WORKSPACE ?? root),
  HH_WEB_CONVERSATION: arg("--conversation") ?? "auto",
  ...(arg("--db-root") ? { HH_WEB_DATABASE_ROOT: resolve(arg("--db-root")) } : {}),
  ...(arg("--port") ? { HH_WEB_PORT: arg("--port") } : {}),
  ...(arg("--lan-ip") ? { HH_WEB_LAN_IP: arg("--lan-ip") } : {}),
  ...(arg("--runtime") ? { HH_WEB_RUNTIME: resolve(arg("--runtime")) } : {}),
  ...(arg("--mcp-config") ? { HH_WEB_MCP_CONFIG: resolve(arg("--mcp-config")) } : {}),
})
delete process.env.HH_DESKTOP_EXTENSION_CONTROL_URL
delete process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET
console.log("Starting independent Harness Web Host (Node, no Desktop/extension manager)")
const [{ runChatWorkspace, createDesktopHost }, { loadBundledVendor }] = await Promise.all([
  import(new URL("../../../package/chat-workspace-web/dist/main.mjs", import.meta.url)),
  import("./vendor-provider-loader.mjs"),
])
try {
  await runChatWorkspace(createDesktopHost, loadBundledVendor)
} catch (cause) {
  if (cause?.cause?.code !== "EADDRINUSE") throw cause
  console.error(`Cổng ${arg("--port") ?? process.env.HH_WEB_PORT} đang được sử dụng. ` +
    "Hãy dùng Web Host đang chạy, hoặc dừng nó trước khi khởi động lại. " +
    "Không chạy hai Web Host cùng ghi một database.")
  process.exitCode = 1
}
