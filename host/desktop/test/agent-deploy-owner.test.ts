import { expect, test } from "bun:test"
import { createDesktopAgentDeploySupport, type DesktopAgentDeployDependencies }
  from "../src/desktop_host.agent_deploy.support_public.js"

const entry = {
  id: "sample", name: "Sample", version: "1", description: "sample extension",
  icon: "box", location: "right", capability: "models.register",
  view: "right.panel", logicMode: "embedded", installed: true,
  script: "panel.js", style: "panel.css", modelPrefixes: ["sample/"],
  requestedApis: ["chat_workspace.models.register"],
}

function fixture(options: { install?: boolean; failValidation?: boolean } = {}) {
  const events: string[] = []
  const candidate = { instance: "candidate" }
  const catalog = {
    list: async () => [{ ...entry }],
    isShipped: async () => true,
    requireInstalled: async () => ({ ...entry }),
    publish: async () => { events.push("publish") },
    install: async () => { events.push("install") },
  }
  const dependencies = {
    root: "D:\\harness",
    catalog: Promise.resolve(catalog),
    extensionRuntime: {
      stageExtension: async () => { events.push("stage"); return candidate },
      promoteStaged: async () => { events.push("promote") },
      discardStaged: async () => { events.push("discard") },
    },
    extensionPackage: {
      readGeneratedExtension: async () => ({ spec: entry, toml: "" }),
      buildExtensionPackage: async () => { events.push("build") },
      validateExtensionInstall: async (_spec: unknown, handle: unknown) => {
        expect(handle).toBe(candidate)
        events.push("validate")
        if (options.failValidation) throw Error("candidate rejected")
      },
    },
    registerOwnedModels: async (_spec: unknown, handle: unknown) => {
      expect(handle).toBe(candidate)
      events.push("models")
    },
    getPanel: () => ({ extensionId: "sample" }),
    closeExtension: async () => { events.push("close") },
    closeRetainedExtension: async () => { events.push("close-retained") },
    notifyRenderer: async (method: string) => { events.push("notify:" + method) },
    resultError: (cause: unknown) => ({ value: null, error: {
      type: "test_error", message: String(cause),
    } }),
  } as unknown as DesktopAgentDeployDependencies
  return { events, handler: createDesktopAgentDeploySupport(dependencies).handleAgentExtensionCommand }
}

test("publish-only builds and refreshes without evicting a resident extension", async () => {
  const { handler, events } = fixture()
  const result = await handler({ method: "deploy", extensionId: "sample", install: false })
  expect(result.error).toBeNull()
  expect(events).toEqual(["build", "notify:refresh"])
})

test("approved install validates a candidate before transferring ownership", async () => {
  const { handler, events } = fixture()
  const result = await handler({ method: "deploy", extensionId: "sample", install: true })
  expect(result.error).toBeNull()
  expect(events).toEqual([
    "build", "stage", "validate", "models", "close",
    "close-retained", "promote", "install", "discard", "notify:reload",
  ])
})

test("invalid candidate never closes or replaces a running extension", async () => {
  const { handler, events } = fixture({ failValidation: true })
  const result = await handler({ method: "deploy", extensionId: "sample", install: true })
  expect(result.error).not.toBeNull()
  expect(events).toEqual(["build", "stage", "validate", "discard"])
})

test("agent open uses installed extension and skips the deployment path", async () => {
  const { handler, events } = fixture()
  const result = await handler({ method: "open", extensionId: "sample", conversationId: "conversation-a" })
  expect(result.error).toBeNull()
  expect(events).toEqual(["notify:open"])
})
