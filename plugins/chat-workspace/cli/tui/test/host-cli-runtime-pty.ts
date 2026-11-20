/** Manual PTY reproduction harness: bun test/host-cli-runtime-pty.ts */
import { serialize, deserialize } from "node:v8"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"

const id = `pty-${randomUUID()}`
const endpoint = process.platform === "win32"
  ? `\\\\.\\pipe\\hh-tui-pty-${randomUUID()}`
  : `/tmp/hh-tui-pty-${randomUUID()}.sock`
const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")
const hub = await HubChannel.own(endpoint, executable)
try {
  const readyHandle = await hub.register(`host.${id}.ui.ready`)
  await hub.register(`host.${id}.send`)
  await hub.register(`host.${id}.page`)
  const child = Bun.spawn([process.execPath, "--preload", "@opentui/solid/preload",
    resolve(import.meta.dir, "../src/chat_container/container.public.tsx")], {
    cwd: resolve(import.meta.dir, ".."),
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
    env: { ...process.env, HH_TUI_HUB_ENDPOINT: endpoint,
      HH_TUI_HUB_EXECUTABLE: executable, HH_TUI_CONVERSATION_ID: id },
  })
  const received = await Promise.race([
    hub.receive(readyHandle),
    child.exited.then(code => { throw new Error(`TUI exited early (${code})`) }),
  ])
  if (received.kind !== "data") throw new Error("TUI ready not delivered")
  const identity: unknown = deserialize(Buffer.from(received.payload))
  if (typeof identity !== "object" || identity === null) throw new Error("Invalid ready")
  await hub.send(`tui.${id}.init`, serialize({
    models: [{ model_id: "pty-model", name: "PTY Model", provider: "openai", context_limit: 32768 }],
    activeModelId: "pty-model", accessOptions: [{ id: "none", description: "No network" }],
    activeAccessId: "none", placeholder: "TUI REAL PTY READY",
  }))
  await hub.send(`tui.${id}.render`, serialize({ type: "append", items: [
    { id: "pty-item", type: "reply", content: "PTY_RENDER_SUCCESS" },
  ] }))
  const code = await child.exited
  process.stderr.write(`TUI PTY EXIT=${code}\n`)
  if (code !== 0) throw new Error(`Unexpected TUI exit code ${code}`)
} finally { hub.close() }
