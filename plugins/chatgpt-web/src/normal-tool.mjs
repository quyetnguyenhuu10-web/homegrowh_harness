import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { parse, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { projectRawToolResultText } from "./tool-result-text.mjs";

const DEFAULT_WORKSPACE = fileURLToPath(new URL("../../../", import.meta.url));
const TOOL_HOST = fileURLToPath(new URL("../../../package/tools/dist/src/_runtime/tool_host.js", import.meta.url));
const READ_TOOLS = new Set(["read", "glob", "grep"]);
const WRITE_TOOLS = new Set(["write"]);
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;
const EXECUTION_TIMEOUT_MS = 5 * 60 * 1000;

function secureWorkspace(path) {
  const workspace = realpathSync(path);
  if (!statSync(workspace).isDirectory() || workspace === parse(workspace).root)
    throw new Error("Normal MCP workspace must be an existing directory below the volume root");
  return workspace;
}

/**
 * A plugin-owned tool-only executor. It never submits a model Request, invents
 * a Session V2 turn or forwards the special `normal` marker to ToolRelay.
 *
 * The Node permission boundary is applied to the CHILD, not to the MCP host.
 * There is deliberately no `--allow-child-process` or `--allow-worker` grant.
 * Terminal, computer-use and other Session-owned tools fail closed until a
 * proper sandboxed owner exists; never run them in an unrestricted child.
 */
export function createNormalToolExecutor({
  workspacePath = process.env.HH_CHATGPT_WEB_NORMAL_WORKSPACE || DEFAULT_WORKSPACE,
  allowWrite = process.env.HH_CHATGPT_WEB_NORMAL_WRITE === "1",
  executable = process.execPath,
  toolHostPath = TOOL_HOST,
  timeoutMs = EXECUTION_TIMEOUT_MS,
} = {}) {
  let workspace;
  function getWorkspace() {
    return workspace ??= secureWorkspace(workspacePath);
  }

  return async function invokeNormalTool({ tool_name: name, arguments: args }) {
    const write = WRITE_TOOLS.has(name);
    if (!READ_TOOLS.has(name) && !write) {
      throw new Error(`Direct MCP normal mode does not support ${name}: this tool requires a Session-owned runtime`);
    }
    if (write && !allowWrite) {
      throw new Error("Direct MCP normal writes are disabled; set HH_CHATGPT_WEB_NORMAL_WRITE=1 explicitly to allow workspace-only writes");
    }
    const currentWorkspace = getWorkspace();
    // Refuse to fall back to an unrestricted Node process when the compiled
    // TypeScript tool host is absent or the Node runtime lacks permissions.
    if (!statSync(toolHostPath).isFile()) throw new Error("The compiled Harness tool host is missing");
    const hostRelative = relative(currentWorkspace, realpathSync(toolHostPath));
    if (hostRelative === ".." || hostRelative.startsWith(`..${sep}`)
      || isAbsolute(hostRelative)) {
      throw new Error("Normal MCP workspace must contain the trusted compiled tool host; refusing broader filesystem access");
    }
    const request = JSON.stringify({
      version: 1,
      tool: name,
      toolCall: { id: `normal_${randomUUID()}`, type: "function",
        function: { name, arguments: args } },
      context: { repositoryPath: currentWorkspace },
      readFiles: [],
    });
    if (Buffer.byteLength(request) > 1024 * 1024)
      throw new Error("Direct MCP request exceeds the 1 MiB input limit");

    const argv = ["--permission", `--allow-fs-read=${currentWorkspace}`,
      ...(write ? [`--allow-fs-write=${currentWorkspace}`] : []), toolHostPath];
    const response = await new Promise((done, fail) => {
      const child = spawn(executable, argv, {
        cwd: currentWorkspace, windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        // Do not leak the provider credential or arbitrary Node flags to tools.
        env: Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "HOME", "USERPROFILE"]
          .filter(key => process.env[key] !== undefined)
          .map(key => [key, process.env[key]])),
      });
      const out = [], err = [];
      let stdoutSize = 0, stderrSize = 0, settled = false;
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error("Direct MCP tool exceeded its execution deadline"));
      }, timeoutMs);
      timer.unref?.();
      function finish(error, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) fail(error); else done(value);
      }
      child.stdout.on("data", chunk => {
        stdoutSize += chunk.length;
        if (stdoutSize > MAX_OUTPUT_BYTES) {
          child.kill(); finish(new Error("Direct MCP tool output exceeded 12 MiB"));
        } else out.push(chunk);
      });
      child.stderr.on("data", chunk => {
        stderrSize += chunk.length;
        if (stderrSize > 64 * 1024) {
          child.kill(); finish(new Error("Direct MCP tool stderr exceeded 64 KiB"));
        } else err.push(chunk);
      });
      child.once("error", error => finish(error));
      child.once("close", code => {
        if (code !== 0) return finish(new Error(`Direct MCP tool host exited (${code}): ${Buffer.concat(err).toString("utf8").slice(0, 1000)}`));
        try { finish(null, JSON.parse(Buffer.concat(out).toString("utf8"))); }
        catch { finish(new Error("Direct MCP tool host returned invalid JSON")); }
      });
      child.stdin.on("error", error => finish(error));
      child.stdin.end(request);
    });
    if (response?.ok !== true || typeof response.result?.content !== "string") {
      if (response?.ok === false) throw new Error(response.error?.message || "Direct MCP tool failed");
      throw new Error("Direct MCP tool returned an invalid result envelope");
    }
    // The TypeScript batch executors return {ok,results,modelText} inside the
    // canonical tool message. Unlike the standard Session V2 result wrapper,
    // this inner batch envelope is not a rule-selectable `results[0].value`.
    // Extract its declared modelText first; never stringify it for ChatGPT.
    let parsed;
    try { parsed = JSON.parse(response.result.content); } catch { /* verbatim text */ }
    const content = typeof parsed?.modelText === "string"
      ? parsed.modelText : projectRawToolResultText(response.result.content);
    return { content: [{ type: "text", text: content }],
      ...(parsed?.ok === false ? { isError: true } : {}) };
  };
}
