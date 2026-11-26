// Execution port only. Rust owns every resident, staged replacement, catalog,
// model registration, panel and HTTP capability. This worker runs one plugin
// through the existing schema-validating loader. It has no Host owner import.
import { connect } from "node:net"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { PluginRegistry } from "@hh/plugin"

const [manifestPath, ordering, portText] = process.argv.slice(2)
const grant = process.env.HH_PLUGIN_EXECUTION_GRANT
delete process.env.HH_PLUGIN_EXECUTION_GRANT
const port = Number(portText)
if (!isAbsolute(manifestPath ?? "") || !["serial", "parallel"].includes(ordering) ||
    !Number.isInteger(port) || port <= 0 || port > 65535 || !/^[0-9a-f]{64}$/.test(grant ?? ""))
  throw Error("Invalid execution worker configuration")

const socket = connect({ host: "127.0.0.1", port })
socket.on("error", () => process.exit(1))
socket.on("close", () => process.exit(0))
await new Promise(resolve => socket.once("connect", resolve))
const send = packet => new Promise((resolve, reject) => {
  const data = JSON.stringify(packet) + "\n"
  if (Buffer.byteLength(data) > 16 * 1024 * 1024) { reject(Error("Execution response exceeds frame limit")); return }
  socket.write(data, error => error ? reject(error) : resolve())
})
const failure = cause => ({ value: null, error: normalize_error(cause, {source:"plugin_loader",operation:"api_invoke"}) })
try {
  const loaded = await new PluginRegistry({ is_hh_error, normalize_error }).load(manifestPath)
  if (loaded.error) { await send({type:"ready", grant, result:loaded}); socket.end() }
  else {
    const apis = new Map(loaded.value.apis.map(api => [api.name, api]))
    // Only validated manifest metadata crosses this boundary, not JS handles.
    await send({type:"ready", grant, result:{value:loaded.value.manifest,error:null}})
    const lines = createInterface({ input: socket, crlfDelay: Infinity })
    let serial = Promise.resolve()
    const execute = async line => {
      let id
      try {
        if (Buffer.byteLength(line) > 16 * 1024 * 1024) throw Error("Oversized execution request")
        const request = JSON.parse(line)
        if (request.type !== "invoke" || typeof request.id !== "string" ||
            typeof request.api !== "string" || !request.input || typeof request.input !== "object" || Array.isArray(request.input))
          throw Error("Invalid execution request")
        id = request.id
        const api = apis.get(request.api)
        if (!api) throw {source:"desktop",operation:"panel_invoke",type:"protocol_error",message:"Plugin has no requested API",data:[{name:request.api}],causes:[]}
        await send({type:"reply",id,result:await api.invoke(request.input)})
      } catch (cause) {
        if (id === undefined) socket.destroy()
        else await send({type:"reply",id,result:failure(cause)}).catch(()=>socket.destroy())
      }
    }
    lines.on("line", line => {
      if (ordering === "serial") serial = serial.then(()=>execute(line),()=>execute(line))
      else void execute(line)
    })
  }
} catch (cause) {
  await send({type:"ready",grant,result:failure(cause)}).catch(()=>{})
  socket.end()
}
