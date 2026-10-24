import { createServer } from "node:net"

// Raw loopback HTTP fixture controls framing explicitly. Its messages contain
// only generated test data; no real MCP configuration or credentials are read.
const sockets = new Set()
const server = createServer(socket => {
  sockets.add(socket)
  socket.on("close", () => sockets.delete(socket))
  let buffer = Buffer.alloc(0), handled = false
  socket.on("data", bytes => {
    buffer = Buffer.concat([buffer, bytes])
    const headerEnd = buffer.indexOf("\r\n\r\n")
    if (headerEnd < 0 || handled) return
    const headers = buffer.subarray(0, headerEnd).toString()
    const length = Number(/content-length:\s*(\d+)/i.exec(headers)?.[1] ?? 0)
    if (buffer.length < headerEnd + 4 + length) return
    handled = true
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString()
    const reply = (status, text = "") => socket.end("HTTP/1.1 " + status + "\r\nContent-Type: application/json\r\nContent-Length: " + Buffer.byteLength(text) + "\r\nConnection: close\r\n\r\n" + text)
    const input = JSON.parse(body)
    console.log(JSON.stringify({ request: input }))
    if (!Object.hasOwn(input, "id")) { reply("202 Accepted"); return }
    let result, error
    if (input.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    else if (input.method === "tools/list") result = input.params?.cursor
      ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
      : { tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "page-two" }
    else if (input.method === "tools/call") {
      if (input.params.name === "failure") error = { code: -32602, message: "original fixture error", data: { retained: 42 } }
      else result = { content: [{ type: "text", text: JSON.stringify(input.params) }] }
    } else throw new Error("Unexpected fixture method")
    const text = JSON.stringify({ jsonrpc: "2.0", id: input.id, ...(error ? { error } : { result }) })
    reply("200 OK", text)
  })
})
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/mcp` })))
process.stdin.resume()
process.stdin.on("end", () => { for (const socket of sockets) socket.destroy(); server.close() })
