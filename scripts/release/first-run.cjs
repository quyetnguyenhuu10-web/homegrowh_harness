"use strict";
const fs = require("node:fs");
const path = require("node:path");

function seedOnce(file, contents) {
  try { fs.writeFileSync(file, contents, { encoding: "utf8", flag: "wx" }); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
}
const tomlPath = value => value.replace(/\\/g, "/");
const quote = value => JSON.stringify(tomlPath(value));

function prepareUserState({ appRoot, runtimeRoot, stateRoot }) {
  const bin = path.join(runtimeRoot, "bin");
  const config = path.join(stateRoot, "config");
  const data = path.join(stateRoot, "data");
  const profile = path.join(stateRoot, "profile");
  const workspace = path.join(stateRoot, "workspace");
  for (const dir of [config, data, profile, workspace]) fs.mkdirSync(dir, { recursive: true });
  const template = fs.readFileSync(path.join(runtimeRoot, "configs", "runtimev2.toml"), "utf8");
  const relocated = template
    .replaceAll("../bin/", `${tomlPath(bin)}/`)
    .replaceAll("../executable/", `${tomlPath(bin)}/`)
    .replaceAll("../package/tools/src/", `${tomlPath(path.join(bin, "tool_runtime_tools", "src"))}/`);
  if (/\.\.\/(?:bin|executable|package\/tools\/src)\//.test(relocated))
    throw new Error("Unresolved runtime executable locator in release configuration");
  seedOnce(path.join(config, "runtimev2.toml"), relocated);

  const settings = [
    `tool_definitions_path = ${quote(path.join(bin, "tool_runtime_tools", "src", "tool_groups", "standard.json"))}`,
    'active_model = "gpt-5.6-sol"', "", "[[model]]",
    'active_endpoint = "https://api.openai.com/v1/responses"',
    'model_id = "gpt-5.6-sol"', 'name = "GPT-5.6 Sol"',
    'credential_id = "openai/default"',
    'include_thinking_in_history = true', 'reasoning_effort = "medium"',
    'reasoning_efforts = ["low", "medium", "high"]',
    'multimodal = ["image"]', 'context_limit = 1050000',
    'compact_threshold = 840000',
    `compaction_prompt_path = ${quote(path.join(config, "COMPACTION.md"))}`, "",
  ].join("\n");
  seedOnce(path.join(config, "settings.toml"), settings);
  seedOnce(path.join(config, "COMPACTION.md"),
    fs.readFileSync(path.join(appRoot, "COMPACTION.md"), "utf8"));
  seedOnce(path.join(config, "mcp.toml"), "# Add MCP servers through the application.\n");
  return { bin, stateRoot, args: [
    "--profile", profile, "--runtime-config", path.join(config, "runtimev2.toml"),
    "--db-root", data, "--mcp-config", path.join(config, "mcp.toml"),
    "--workspace", workspace,
  ] };
}
module.exports = { prepareUserState };
