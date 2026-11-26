import { browserReactPeers } from "../../../../plugins/chat-workspace/scripts/react-peers.js"

const [entry, outdir] = Bun.argv.slice(2)
if (!entry || !outdir) throw Error("Expected fixture entrypoint and output directory")
const build = await Bun.build({
  entrypoints: [entry],
  outdir,
  target: "browser",
  plugins: [browserReactPeers],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
})
if (!build.success) throw new AggregateError(build.logs, "Stream scroll fixture build failed")
