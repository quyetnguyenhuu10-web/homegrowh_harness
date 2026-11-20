import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { plugin } from "../src/panel/plugin.public.js"
import { GitHubErrorBanner } from "../src/panel/error_banner.js"
import { clearPanelError, panelError, panelErrorStore, reportPanelError } from "../src/panel/panel_view.public.js"
import { invokePanel } from "../src/panel/client.js"
import { openGitPanelServer } from "../src/panel/data_server.js"
import { normalize_error } from "../../../package/error_contract/error.mjs"
import { resolve } from "node:path"
import { is_hh_error } from "../../../package/error_contract/error.mjs"

test("Git panel opens non-Git directories without Git errors or watcher", async () => {
  const path = await mkdtemp(join(tmpdir(), "hh-github-panel-no-git-"))
  const instanceId = "non-git-test"
  // The sandbox may place OS temp directories inside a parent Git checkout.
  // Stop Git discovery at the temp root for this intentionally non-Git fixture.
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES
  process.env.GIT_CEILING_DIRECTORIES = tmpdir()
  try {
    const mounted = await plugin.invoke({ api: 3, input: { instanceId, repositoryPath: path } })
    expect("ready" in mounted && mounted.ready).toBe(true)
    if (!("url" in mounted) || !mounted.url) throw Error("Missing plugin-owned Git URL")
    expect(mounted.url.startsWith("http://127.0.0.1:")).toBe(true)
    const invoke = async (operation: string) => {
      const response = await fetch(new URL("api", mounted.url), { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, args: {} }) })
      return response.json() as Promise<{ value: unknown; error: unknown }>
    }
    const status = (await invoke("repository_status")).value
    expect(status).toMatchObject({ git: false, root: { path } })
    {
      const reason = (await invoke("comparison_refs")).error
      expect(is_hh_error(reason)).toBe(true)
      if (is_hh_error(reason)) {
        expect(reason.source).toBe("github")
        expect(reason.operation).toBe("comparison_refs")
        expect(reason.message).toContain("not a Git repository")
        expect(reason.data.length).toBeGreaterThan(0)
      }
    }
    expect(await plugin.invoke({ api: 5, input: { instanceId } })).toEqual({ closed: true })
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling
    await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})

test("repository startup errors are retained by GitHub, not returned as Host resolution errors", async () => {
  const path = join(tmpdir(), "hh-missing-github-repository-" + crypto.randomUUID())
  const instanceId = "git-startup-failure"
  const mounted = await plugin.invoke({ api: 3, input: { instanceId, repositoryPath: path } })
  expect("ready" in mounted && mounted.ready).toBe(true)
  if (!("url" in mounted) || !mounted.url) throw Error("Missing plugin-owned Git URL")
  expect(mounted.url.startsWith("http://127.0.0.1:")).toBe(true)
  try {
    const response = await fetch(new URL("api", mounted.url), { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "repository_status", args: {} }) })
    expect(response.status).toBe(500)
    expect((await response.json() as { error: unknown }).error).toMatchObject({
      source: "github", operation: "repository_open", type: "system_error",
      data: expect.any(Array), causes: [],
    })
  } finally {
    expect(await plugin.invoke({ api: 5, input: { instanceId } })).toEqual({ closed: true })
  }
})

test("Git buffer-driven repository switch stays in the same instance and recovers from ENOENT", async () => {
  const first = await mkdtemp(join(tmpdir(), "hh-github-repo-first-"))
  const second = await mkdtemp(join(tmpdir(), "hh-github-repo-second-"))
  const missing = join(tmpdir(), "hh-github-repo-missing-" + crypto.randomUUID())
  const instanceId = "github-repo-event-" + crypto.randomUUID()
  try {
    const mounted = await plugin.invoke({ api: 3, input: { instanceId, repositoryPath: first } })
    if (!("url" in mounted) || !mounted.url) throw Error("Missing Git plugin-owned URL")
    const url = mounted.url
    const rpc = async (operation: string, args: Record<string, unknown> = {}) => {
      const response = await fetch(new URL("api", url), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation, args }),
      })
      return { status: response.status,
        body: await response.json() as { value: unknown; error: unknown } }
    }
    try {
      const before = await rpc("repository_status")
      expect(before.body.value).toMatchObject({ root: { path: await (await import("node:fs/promises")).realpath(first) } })
      const changed = await rpc("set_repository", { repositoryPath: second })
      expect(changed.body.error).toBeNull()
      expect(changed.body.value).toMatchObject({ updated: true })
      const after = await rpc("repository_status")
      expect(after.body.value).toMatchObject({ root: { path: await (await import("node:fs/promises")).realpath(second) } })
      const failed = await rpc("set_repository", { repositoryPath: missing })
      expect(failed.status).toBe(500)
      expect(failed.body.error).toMatchObject({
        source: "github", operation: "repository_switch", type: "system_error",
        message: expect.stringContaining("ENOENT"),
      })
      const recovered = await rpc("set_repository", { repositoryPath: first })
      expect(recovered.body.error).toBeNull()
      expect((await rpc("repository_status")).body.value)
        .toMatchObject({ root: { path: await (await import("node:fs/promises")).realpath(first) } })
      expect(mounted.url).toBe(url)
    } finally {
      expect(await plugin.invoke({ api: 5, input: { instanceId } })).toEqual({ closed: true })
    }
  } finally {
    await Promise.all([rm(first, { recursive: true, force: true }),
      rm(second, { recursive: true, force: true })])
  }
})

test("GitHub owns its error banner and preserves nested HHError from Host/Loader", () => {
  const leaf = { source: "github", operation: "changes", type: "system_error",
    message: "Git command failed", data: [{ status: 128 }], causes: [] }
  const wrapper = { source: "plugin_loader", operation: "invoke", type: "dependency_error",
    message: "Plugin operation failed", data: ["github"], causes: [leaf] }
  try {
    expect(reportPanelError(wrapper, "changes")).toBe(wrapper)
    expect(panelError()).toBe(wrapper)
    const html = renderToStaticMarkup(<GitHubErrorBanner store={panelErrorStore}/>)
    expect(html).toContain('class="github-panel-error-banner"')
    expect(html).toContain("Git command failed")
    expect(html).toContain("github · changes")
    expect(html).toContain("Sao chép lỗi đầy đủ")
    expect(html).not.toContain("Plugin operation failed")
  } finally {
    clearPanelError()
  }
  expect(panelError()).toBeNull()
})

test("GitHub client forwards original Git transport error into its own banner", async () => {
  const failure = { source: "github", operation: "changes", type: "dependency_error",
    message: "Git data request rejected", data: [{ request: "changes" }], causes: [] }
  const before = Object.getOwnPropertyDescriptor(globalThis, "fetch")
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => new Response(JSON.stringify({ value: null, error: failure }), { status: 500 }),
  })
  try {
    await expect(invokePanel("changes", { scope: "branch" }, reportPanelError)).rejects.toEqual(failure)
    expect(panelError()).toEqual(failure)
    const banner = renderToStaticMarkup(<GitHubErrorBanner store={panelErrorStore}/>)
    expect(banner).toContain("Git data request rejected")
    expect(banner).toContain("github · changes")
  } finally {
    if (before) Object.defineProperty(globalThis, "fetch", before)
    else Reflect.deleteProperty(globalThis, "fetch")
    clearPanelError()
  }
})

test("Git-owned transport sends a >16 MiB diff directly and closes with its panel", async () => {
  const patch = "diff --git a/example b/example\n" + "x".repeat(17 * 1024 * 1024)
  const server = await openGitPanelServer(resolve(import.meta.dir, "../dist"), async operation => {
    if (operation !== "change_diff") throw Error("Unexpected Git operation")
    return { path: "/example", kind: "diff", patch }
  }, normalize_error)
  const rpc = new URL("api", server.url)
  try {
    const response = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "change_diff", args: {} }) })
    expect(response.status).toBe(200)
    const result = await response.json() as { value: { patch: string } }
    expect(result.value.patch).toBe(patch)
  } finally { await server.close() }
  await expect(fetch(rpc)).rejects.toThrow()
})

test("Git transport uses its Public owner's canonical nested error envelope", async () => {
  const rootCause = Object.assign(new Error("Opening repository failed"), {
    code: "EACCES", errno: -13, syscall: "open", path: "/repository/.git",
  })
  const failure = new Error("Could not read repository", { cause: rootCause })
  const server = await openGitPanelServer(resolve(import.meta.dir, "../dist"),
    async () => { throw failure }, normalize_error)
  try {
    const response = await fetch(new URL("api", server.url), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "repository_status", args: {} }),
    })
    expect(response.status).toBe(500)
    const reply = await response.json() as { value: unknown; error: unknown }
    expect(reply.value).toBeNull()
    expect(reply.error).toEqual(JSON.parse(JSON.stringify(normalize_error(failure, {
      source: "github", operation: "panel_transport",
    }))))
  } finally { await server.close() }
})
