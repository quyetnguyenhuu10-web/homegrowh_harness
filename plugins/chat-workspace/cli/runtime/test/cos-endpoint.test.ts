import { expect, test } from "bun:test"
import { bindCosEndpoint } from "../src/lib/cos-endpoint.js"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

test("ChatGPT model routes by trusted Harness conversation ID outside Session V2", () => {
  const model = "chatgpt-web-cos/native-mcp"
  const base = "http://127.0.0.1:20132/v1/responses"
  const first = bindCosEndpoint(base, model, "thread-123")
  const second = bindCosEndpoint(base, model, "thread-456")
  expect(first).toBe("http://127.0.0.1:20132/v1/responses?hh_conversation_id=thread-123")
  expect(second).not.toBe(first)
  expect(bindCosEndpoint("https://api.openai.com/v1/responses", "gpt-6", "thread-123"))
    .toBe("https://api.openai.com/v1/responses")
  expect(() => bindCosEndpoint(base, model, "../wrong")).toThrow()
  expect(() => bindCosEndpoint(base + "?hh_conversation_id=bad", model, "thread-123")).toThrow()
  expect(() => bindCosEndpoint("http://evil.invalid:20132/v1/responses", model, "thread-123")).toThrow()
})

test("ChatGPT URL matches the native Session V2 tool rules and the existing Responses DSL", () => {
  const root = resolve(import.meta.dirname, "../../../../..")
  const registry = JSON.parse(readFileSync(resolve(root, "configs/model_protocol.json"), "utf8"))
  const nativeRoutes = JSON.parse(readFileSync(resolve(root,
    "lib/model_protocol/src/tools_use/url_routes.json"), "utf8"))
  const bound = new URL(bindCosEndpoint("http://127.0.0.1:20132/v1/responses",
    "chatgpt-web-cos/native-mcp", "thread-123"))
  const matchingDsl = registry.routes.filter((route: { host?: string; suffix?: string; url?: string }) =>
    route.url ? route.url === bound.href : route.host === bound.hostname &&
      typeof route.suffix === "string" && bound.pathname.endsWith(route.suffix))
  const matchingToolRoutes = nativeRoutes.endpoints.filter((route: { suffix: string }) =>
    bound.pathname.endsWith(route.suffix))
  expect(matchingDsl).toHaveLength(1)
  expect(registry.protocols[matchingDsl[0].protocol].request.endpoint).toBe("responses")
  expect(matchingToolRoutes).toEqual([{ suffix: "/responses", key: "responses" }])
  expect(nativeRoutes.vendors.find((vendor: { host: string }) =>
    vendor.host === bound.hostname)?.file).toBe("openai.json")
})
