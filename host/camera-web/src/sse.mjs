// Incremental UTF-8 SSE reader. A transport EOF is not a completion receipt.
export async function* events(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = "", data = [], name = "", size = 0
  function line(value) {
    if (value === "") {
      if (!data.length) { name = ""; return undefined }
      const text = data.join("\n")
      const eventName = name
      data = []
      name = ""
      size = 0
      if (text === "[DONE]") return undefined
      const value = JSON.parse(text)
      if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("SSE payload must be an object")
      if (!value.type && eventName && eventName !== "message") value.type = eventName
      return value
    }
    if (value.startsWith("event:")) name = value.slice(6).replace(/^ /,"")
    if (value.startsWith("data:")) {
      const part = value.slice(5).replace(/^ /,"")
      data.push(part)
      size += part.length + 1
    }
    if (size > 8 * 1024 * 1024)
      throw Error("SSE frame too large")
  }
  try {
    for (;;) {
      const {value, done} = await reader.read()
      pending += done ? decoder.decode() : decoder.decode(value, {stream:true})
      let i
      while ((i = pending.search(/[\r\n]/)) >= 0) {
        if (!done && pending[i] === "\r" && i === pending.length - 1) break
        const next = pending[i] === "\r" && pending[i+1] === "\n" ? i+2 : i+1
        const frame = line(pending.slice(0,i))
        pending = pending.slice(next)
        if (frame !== undefined) yield frame
      }
      if (pending.length > 8 * 1024 * 1024) throw Error("SSE line too large")
      if (done) break
    }
  } finally {
    try { await reader.cancel() } catch {}
    reader.releaseLock()
  }
}
