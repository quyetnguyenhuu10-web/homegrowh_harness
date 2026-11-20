import { error, object } from "../src/protocol.public.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { join } from "node:path"
import { externalWorkspaceDirectory } from "../internal/session/src/session.workspace_access.js"
import { checkAccess } from "../internal/session/src/session.validate.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import type { HostEvent } from "../src/protocol.public.js"

// Run fault injection in its own process: no fs mock may escape into another
// owner's tests, workers, SQLite or the live filesystem.
async function nodeModule(source: URL): Promise<string> {
  const build = await Bun.build({ entrypoints: [fileURLToPath(source)], target: "node", format: "esm",
    external: ["node:fs", "node:fs/promises"] })
  if (!build.success) throw new AggregateError(build.logs, "Cannot compile owner for fault injection")
  return "data:text/javascript;base64," + Buffer.from(await build.outputs[0]!.text()).toString("base64")
}

test("journal preserves independent write, close, publish, cleanup and directory sync failures", async () => {
  const moduleUrl = await nodeModule(new URL("../internal/event_dispatcher/src/session_commit_journal.ts", import.meta.url))
  const errorUrl = new URL("../../error_contract/error.mjs", import.meta.url).href
  const code = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import assert from "node:assert/strict";
    import { normalize_error } from ${JSON.stringify(errorUrl)};
    const issue = operation => ({source:"test_os",operation,type:"system_error",message:operation,
      data:[{code:5,path:"original",api:operation}],causes:[{source:"native",operation:"root",type:"system_error",message:"root",data:[{code:12}],causes:[]}]});
    let fails = {}, bytes, published = false;
    const run = async name => { if (fails[name]) throw fails[name]; };
    Object.assign(fs, {
      mkdir: async () => {},
      open: async (_path, flags) => flags === "wx" ? {
        writeFile: async value => {bytes=value; await run("write")},
        sync: async () => run("file_sync"), close: async () => run("file_close"),
      } : {sync: async () => run("directory_sync"), close: async () => run("directory_close")},
      readFile: async () => bytes, readdir: async () => [],
      link: async () => {await run("publish"); published=true}, unlink: async () => run("unlink"),
    });
    syncBuiltinESMExports();
    const { writeSessionJournal } = await import(${JSON.stringify(moduleUrl)});
    const record = {version:1,owner:"owner",runId:"run",createdAtMs:1,events:[],terminalFrames:[]};
    for (const names of [["write","file_close","unlink"],["file_sync","file_close"],["publish","unlink"],["directory_sync","directory_close"],["unlink"]]) {
      fails=Object.fromEntries(names.map(name=>[name,issue(name)])); published=false;
      await assert.rejects(writeSessionJournal("unused",record,normalize_error),error=>{
        if(names.length===1) assert.equal(error,fails[names[0]]);
        else assert.deepEqual(error.causes,names.map(name=>fails[name]));
        return true;
      });
      if(names.includes("write")||names.includes("file_sync")||names.includes("publish")) assert.equal(published,false);
      else assert.equal(published,true);
    }
    console.log("JOURNAL_ERRORS_PRESERVED");
  `
  const result = spawnSync("node", ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30000 })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain("JOURNAL_ERRORS_PRESERVED")
})

test("attachment owner preserves original and cleanup failures after closing its stream", async () => {
  const moduleUrl = await nodeModule(new URL("../../../backend/src/backend/attachment_store.ts", import.meta.url))
  const errorUrl = new URL("../../error_contract/error.mjs", import.meta.url).href
  const code = `
    import { normalize_error } from ${JSON.stringify(errorUrl)};
    import fs from "node:fs";
    import promises from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import assert from "node:assert/strict";
    import { Writable } from "node:stream";
    const original={source:"classifier",operation:"classify",type:"validation_error",message:"invalid bytes",data:[{bytes:[1]}],causes:[]};
    const cleanup={source:"fs",operation:"rm",type:"system_error",message:"cleanup failed",data:[{code:5,path:"temp"}],causes:[]};
    let closed=false;
    fs.createWriteStream=()=>{const stream=new Writable({write(_chunk,_encoding,done){done()}});stream.on("close",()=>{closed=true});return stream};
    Object.assign(promises,{mkdir:async()=>{},rename:async()=>{},rm:async()=>{assert.equal(closed,true);throw cleanup}});
    syncBuiltinESMExports();
    const {storeAttachmentBytes}=await import(${JSON.stringify(moduleUrl)});
    const source=async function*(){yield new Uint8Array([1])};
    await assert.rejects(storeAttachmentBytes("unused",source(),{maxBytes:10,sizeError:"large",classify(){throw original}},normalize_error),error=>{
      assert.deepEqual(error.causes,[original,cleanup]);return true;
    });
    console.log("ATTACHMENT_ERRORS_PRESERVED");
  `
  const result = spawnSync("node", ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30000 })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain("ATTACHMENT_ERRORS_PRESERVED")
})

test("workspace validation distinguishes a missing candidate from a broken workspace owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-access-errors-"))
  try {
    const candidate = join(root, "candidate"), workspace = join(root, "workspace")
    await mkdir(candidate)
    await mkdir(workspace)
    expect(await externalWorkspaceDirectory(join(root, "missing"), workspace, normalize_error)).toBeNull()
    await expect(externalWorkspaceDirectory(candidate, join(root, "broken-owner"), normalize_error)).rejects.toMatchObject({
      operation: "workspace_access", data: expect.arrayContaining([expect.objectContaining({ code: "ENOENT", syscall: expect.any(String), path: join(root, "broken-owner") })]),
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("Node row worker preserves its stack, parent clone diagnostics and active owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-row-error-worker-"))
  try {
    const transpiler = new Bun.Transpiler({ loader: "ts", target: "node" })
    const errorUrl = new URL("../../error_contract/error.mjs", import.meta.url).href
    const timelineUrl = import.meta.resolve("@hh/conversation-timeline/timeline")
    for (const name of ["session_row_ram.ts"]) {
      const source = await readFile(new URL("../../../backend/src/backend/" + name, import.meta.url), "utf8")
      const compiled = transpiler.transformSync(source)
      await writeFile(join(root, name.replace(/\.ts$/, ".js")), compiled)
    }
    // Build the same independently launched Public worker entry used by
    // production, while preserving the canonical Timeline and error SDK
    // modules from their original installed locations. The native Worker
    // remains a real Node thread, not a mocked RPC loop.
    const worker = await Bun.build({
      entrypoints: [fileURLToPath(new URL("../../../backend/src/backend/session_row_ram.worker.public.ts", import.meta.url))],
      target: "node", format: "esm",
      external: ["@hh/error-contract", "@hh/conversation-timeline/timeline"],
    })
    if (!worker.success) throw new AggregateError(worker.logs, "Cannot build real row worker")
    const compiledWorker = (await worker.outputs[0]!.text())
      .replaceAll('"@hh/error-contract"', JSON.stringify(errorUrl))
      .replaceAll('"@hh/conversation-timeline/timeline"', JSON.stringify(timelineUrl))
    await writeFile(join(root, "session_row_ram.worker.js"), compiledWorker)
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }))
    const code = `
      import assert from "node:assert/strict";
      import { is_hh_error, normalize_error } from ${JSON.stringify(errorUrl)};
      const {createSessionRowRam}=await import(${JSON.stringify(pathToFileURL(join(root, "session_row_ram.js")).href)});
      const ram=createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error });
      try {
        await assert.rejects(ram.remember("owner",{id:"bad",type:"tool",payload:{callback(){}}}),error=>{
          assert(error.causes[0].data.some(item=>item.name==="DataCloneError"));return true;
        });
        await ram.begin("owner","send");
        await assert.rejects(ram.begin("owner","other"),error=>{
          assert.equal(error.message,"Active Session already owns this conversation");
          assert(error.data.some(item=>typeof item.stack==="string" && item.stack.includes("session_row_ram.worker.js")));
          return true;
        });
        assert.equal(ram.isActive("owner"),true);
      } finally {await ram.dispose()}
      console.log("WORKER_ERRORS_PRESERVED");
    `
    await writeFile(join(root, "probe.mjs"), code)
    const result = spawnSync("node", [join(root, "probe.mjs")], { encoding: "utf8", timeout: 15000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("WORKER_ERRORS_PRESERVED")
  } finally { await rm(root, { recursive: true, force: true }) }
}, 20000)

test("database owner pointer keeps JSON parser diagnostics and path", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-owner-json-error-"))
  try {
    const repositoryFile = join(root, "repo.json")
    const access = { id: "none", network_access: "none", filesystem_access: "read_write" } as const
    await writeFile(repositoryFile, JSON.stringify({ repository: {
      path: root, access: access.id, network_access: access.network_access, filesystem_access: access.filesystem_access,
    } }))
    await writeFile(join(root, "database_owner.json"), "{broken")
    await expect(checkAccess(repositoryFile, root, access, normalize_error)).rejects.toMatchObject({
      operation: "check_access", type: "validation_error", data: [{ path: join(root, "database_owner.json"), payload: "{broken" }],
      causes: [expect.objectContaining({ type: "protocol_error" })],
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("image rejection receipt/event preserve the same filesystem error and create no Send activity", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-image-error-owner-"))
  const workspace = join(root, "workspace")
  await mkdir(workspace)
  const config = await readConfig({ root: join(import.meta.dir, "../../.."), workspace,
    runtimePath: join(import.meta.dir, "../../../configs/runtimev2.toml"), databaseRoot: join(root, "db") }, { error, object })
  const model = { model_id: "vision", name: "Vision", provider: "openai", reasoning_efforts: [],
    multimodal: ["image"], context_limit: 10000 }
  let writes = 0
  const registry = { async resolve(capability: string) { return { error: null, value: {
    async invoke(name: string) {
      if (capability === "session.model") return { value: name === "list_models" ? [model] : model, error: null }
      writes++
      throw Error("Image preflight must not start a Session or write DB")
    },
  } } } }
  const events: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => events.push(event))
  try {
    const created = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    const receipt = await host.request({ method: "send", input: { type: "send", id: "rejected-image",
      conversationId: created.id, text: "test", items: { model_id: "vision", access: "none" },
      images: [{ id: "0".repeat(64), mime: "image/png", size: 1 }] } }) as { error: unknown }
    const event = events.find(item => item.type === "image_send_rejected")
    expect(event).toMatchObject({ type: "image_send_rejected", error: receipt.error })
    expect(receipt.error).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({
      code: "ENOENT", syscall: "stat", path: expect.stringContaining("assets"),
    })]) })
    expect(events.some(item => item.type === "activity" || item.type === "render")).toBe(false)
    expect(writes).toBe(0)
  } finally { await host.close(); await rm(root, { recursive: true, force: true }) }
})
