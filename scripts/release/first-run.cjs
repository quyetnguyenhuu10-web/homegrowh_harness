"use strict";
const fs = require("node:fs");
const path = require("node:path");

function seedOnce(file, contents) {
  try { fs.writeFileSync(file, contents, { encoding: "utf8", flag: "wx" }); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
}
const tomlPath = value => value.replace(/\\/g, "/");
const quote = value => JSON.stringify(tomlPath(value));

function prepareUserState({ appRoot, runtimeRoot, stateRoot, databaseRoot, workspaceDatabaseRoot,
  runtimeTemplateRoot = runtimeRoot, configRoot = path.join(stateRoot, "config") }) {
  const bin = path.join(runtimeRoot, "bin");
  const config = configRoot;
  const data = path.join(stateRoot, "data");
  const profile = path.join(stateRoot, "profile");
  const workspace = path.join(stateRoot, "workspace");
  for (const dir of [config, data, profile, workspace]) fs.mkdirSync(dir, { recursive: true });
  // The installer owns the database selection. Once selected, the same
  // conversation.toml is read by the release bootstrap on every launch;
  // the selected directory is the Session Backend database root.
  const conversationPath = path.join(config, "conversation.toml");
  if (databaseRoot !== undefined) {
    if (typeof databaseRoot !== "string" || !path.isAbsolute(databaseRoot) ||
      !databaseRoot.trim() || databaseRoot.includes("\0"))
      throw new Error("Database directory must be an absolute local path");
    fs.mkdirSync(databaseRoot, { recursive: true });
    fs.writeFileSync(conversationPath,
      `[storage]\nconversation_db_directory = ${quote(path.resolve(databaseRoot))}\n`, "utf8");
  } else {
    // A portable release carries an intentionally empty database locator.
    // Initialize only that first-run placeholder; never replace a database
    // directory already selected by the user or imported by NSIS.
    const initial = `[storage]\nconversation_db_directory = ${quote(data)}\n`;
    let existing;
    try { existing = fs.readFileSync(conversationPath, "utf8"); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    if (existing === undefined) seedOnce(conversationPath, initial);
    else if (existing.replace(/\r\n/g, "\n") === '[storage]\nconversation_db_directory = ""\n')
      fs.writeFileSync(conversationPath, initial, "utf8");
  }
  const { parse, stringify } = require("smol-toml");
  const workspacePath = path.join(config, "chat-workspace.toml");
  let workspaceText;
  try { workspaceText = fs.readFileSync(workspacePath, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const workspaceConfig = workspaceText === undefined ? {} : parse(workspaceText);
  const savedWorkspaceRoot = workspaceConfig.storage?.workspace_db_directory;
  // Older releases shipped ../data/chat-workspace but their supervisor
  // always used LOCALAPPDATA/data/chat-workspace. Preserve that real DB.
  const legacyPlaceholder = savedWorkspaceRoot === "../data/chat-workspace";
  const selectedWorkspaceRoot = workspaceDatabaseRoot ?? (savedWorkspaceRoot === undefined || savedWorkspaceRoot === "" || legacyPlaceholder
    ? path.join(data, "chat-workspace") : savedWorkspaceRoot);
  if (typeof selectedWorkspaceRoot !== "string" || !path.isAbsolute(selectedWorkspaceRoot) || selectedWorkspaceRoot.includes("\0"))
    throw new Error("Workspace Backend DB directory must be an absolute local path");
  const workspaceRoot = path.resolve(selectedWorkspaceRoot);
  const sessionRoot = parse(fs.readFileSync(conversationPath, "utf8")).storage.conversation_db_directory;
  const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (typeof sessionRoot !== "string" || !path.isAbsolute(sessionRoot) || samePath(path.resolve(sessionRoot), workspaceRoot))
    throw new Error("Session Backend and Workspace Backend must use different database directories");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  if (workspaceDatabaseRoot !== undefined || workspaceText === undefined || savedWorkspaceRoot === undefined || savedWorkspaceRoot === "" || legacyPlaceholder) {
    workspaceConfig.storage = { ...workspaceConfig.storage, workspace_db_directory: tomlPath(workspaceRoot) };
    fs.writeFileSync(workspacePath, stringify(workspaceConfig), "utf8");
  }
  const template = fs.readFileSync(path.join(runtimeTemplateRoot, "configs", "runtimev2.toml"), "utf8");
  let relocated = template
    .replaceAll("../bin/", `${tomlPath(bin)}/`)
    .replaceAll("../executable/", `${tomlPath(bin)}/`)
    .replaceAll("../package/tools/src/", `${tomlPath(path.join(bin, "tool_runtime_tools", "src"))}/`);
  if (/\.\.\/(?:bin|executable|package\/tools\/src)\//.test(relocated))
    throw new Error("Unresolved runtime executable locator in release configuration");
  const templateRoots = parse(template).permissions?.read_execute_roots;
  if (Array.isArray(templateRoots)) {
    // Do not carry a nonexistent developer D: drive onto a C:-only PC. Keep
    // existing template roots and explicitly cover the installed/runtime/state
    // volumes (which can differ when the user chooses another drive).
    const roots = [...new Set([...templateRoots.filter(root => fs.existsSync(root)),
      ...[appRoot, runtimeRoot, stateRoot, process.env.SystemRoot].filter(Boolean)
        .map(directory => path.parse(path.resolve(directory)).root)])];
    relocated = relocated.replace(/^read_execute_roots\s*=.*$/m,
      `read_execute_roots = [${roots.map(quote).join(", ")}]`);
  }
  // Generated locators belong to this installation, not to user preferences.
  // Regenerate on launch so moving/reinstalling the app cannot retain old paths.
  fs.writeFileSync(path.join(config, "runtimev2.toml"), relocated, "utf8");
  // The Rust extension registry alone owns first-run installation defaults.

  const settings = [
    `tool_definitions_path = ${quote(path.join(bin, "tool_runtime_tools", "src", "tool_groups", "standard.json"))}`,
    'active_model = "gpt-5.6-sol"', "", "[[model]]",
    'active_endpoint = "https://api.openai.com/v1/responses"',
    'model_id = "gpt-5.6-sol"', 'name = "GPT-5.6 Sol"',
    'provider_id = "openai"', 'protocol_id = "openai_responses"',
    'credential_id = "openai/default"',
    'include_thinking_in_history = true', 'reasoning_effort = "medium"',
    'reasoning_efforts = ["low", "medium", "high"]',
    'multimodal = ["image"]', 'context_limit = 1050000',
    'compact_threshold = 840000',
    `compaction_prompt_path = ${quote(path.join(config, "COMPACTION.md"))}`, "",
  ].join("\n");
  const settingsPath = path.join(config, "settings.toml");
  // Like conversation.toml, the portable archive includes a deliberately
  // empty marker. Initialize only that marker, not a user's saved models.
  let existingSettings;
  try { existingSettings = fs.readFileSync(settingsPath, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  if (existingSettings === undefined) seedOnce(settingsPath, settings);
  else if (existingSettings.trim() === "# User model settings are seeded under LOCALAPPDATA.")
    fs.writeFileSync(settingsPath, settings, "utf8");
  // Provider registry is static transport metadata, not credentials or model
  // endpoints. Keep the release bootstrap aligned with the native model loader
  // which expects it next to runtimev2.toml on every fresh installation.
  seedOnce(path.join(config, "providers.toml"),
    fs.readFileSync(path.join(appRoot, "configs", "providers.toml"), "utf8"));
  seedOnce(path.join(config, "COMPACTION.md"),
    fs.readFileSync(path.join(appRoot, "COMPACTION.md"), "utf8"));
  seedOnce(path.join(config, "mcp.toml"), "# Add MCP servers through the application.\n");
  return { bin, stateRoot, args: [
    "--profile", profile, "--runtime-config", path.join(config, "runtimev2.toml"),
    "--mcp-config", path.join(config, "mcp.toml"),
    "--workspace", workspace,
  ] };
}
module.exports = { prepareUserState };
