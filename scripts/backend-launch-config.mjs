import { resolve, dirname } from "node:path"
import { readFileSync, existsSync } from "node:fs"
import { createRequire } from "node:module"

// Explicit deployments resolve executable defaults inside their own installation.
// A missing deployed binary must fail, never fall back to a checkout target.
export function backendExecutablePaths(root, env, exe = process.platform === "win32" ? ".exe" : "") {
  const { rootInstallation, chatInstallation } = backendLaunchConfig(root, env)
  return {
    rootEntry: resolve(root, env.HH_ROOT_EXECUTABLE ?? (env.HH_ROOT_INSTALLATION !== undefined
      ? resolve(rootInstallation, "bin", "hh-root-transport-g4" + exe)
      : "session-backend/build/release/hh-root-transport-g4" + exe)),
    chatEntry: resolve(root, env.HH_CHAT_EXECUTABLE ?? (env.HH_CHAT_APP_ROOT !== undefined
      ? resolve(chatInstallation, "bin", "hh-chat-backend" + exe)
      : "workspace-backend/build/release/hh-chat-backend" + exe)),
  }
}

// Preserve the original single-installation override contract, while allowing
// separate deployments to declare independent runtime and protocol locations.
export function backendLaunchConfig(root, env) {
  const rootInstallation = resolve(root, env.HH_ROOT_INSTALLATION ?? "session-backend")
  const chatInstallation = resolve(root, env.HH_CHAT_APP_ROOT ?? "workspace-backend/standalone")
  const normalize = value => resolve(root, value)
  const compare = value => process.platform === "win32" ? value.toLowerCase() : value
  const sharedInstallation = compare(rootInstallation) === compare(chatInstallation)
  let rootRuntime, chatRuntime, rootRegistry, chatRegistry
  if (sharedInstallation) {
    // If only one owner supplied a locator, both used it before BACKEND-001.
    // Explicit distinct owner locators are now supported; a common locator
    // remains a default, not a cross-owner requirement.
    const runtime = env.HH_ROOT_NATIVE_CONFIG ?? env.HH_CHAT_RUNTIME_PATH ??
      env.HH_RUNTIME_CONFIG_PATH ?? resolve(rootInstallation, "configs/runtimev2.toml")
    const registry = env.HH_ROOT_PROTOCOL_PATH ?? env.HH_CHAT_PROTOCOL_PATH ??
      resolve(rootInstallation, "configs/model_protocol.json")
    rootRuntime = normalize(env.HH_ROOT_NATIVE_CONFIG ?? runtime)
    chatRuntime = normalize(env.HH_CHAT_RUNTIME_PATH ?? runtime)
    rootRegistry = normalize(env.HH_ROOT_PROTOCOL_PATH ?? registry)
    chatRegistry = normalize(env.HH_CHAT_PROTOCOL_PATH ?? registry)
  } else {
    rootRuntime = normalize(env.HH_ROOT_NATIVE_CONFIG ?? env.HH_RUNTIME_CONFIG_PATH ??
      resolve(rootInstallation, "configs/runtimev2.toml"))
    chatRuntime = normalize(env.HH_CHAT_RUNTIME_PATH ?? env.HH_RUNTIME_CONFIG_PATH ??
      resolve(chatInstallation, "configs/runtimev2.toml"))
    rootRegistry = normalize(env.HH_ROOT_PROTOCOL_PATH ?? resolve(rootInstallation, "configs/model_protocol.json"))
    chatRegistry = normalize(env.HH_CHAT_PROTOCOL_PATH ?? resolve(chatInstallation, "configs/model_protocol.json"))
  }
  return { rootInstallation, chatInstallation, rootRuntime, chatRuntime, rootRegistry, chatRegistry,
    rootCwd: normalize(env.HH_ROOT_CWD ?? rootInstallation),
    chatCwd: normalize(env.HH_CHAT_CWD ?? chatInstallation),
    desktopRuntime: normalize(env.HH_RUNTIME_CONFIG_PATH ?? chatRuntime) }
}

// The monorepo launcher is a deployment composition root. Preserve the
// checkout's configured data locations; standalone owners never look here.
export function prepareManualLaunchStorage(root, env) {
  const rootDefault = env.HH_ROOT_INSTALLATION === undefined && env.HH_ROOT_DATABASE === undefined
  const chatDefault = env.HH_CHAT_APP_ROOT === undefined && env.HH_CHAT_WORKSPACE_ROOT === undefined
  if (!rootDefault && !chatDefault) return env
  const { parse } = createRequire(new URL("../host/desktop/package.json", import.meta.url))("smol-toml")
  const locate = (file, field) => {
    const path = resolve(root, "configs", file)
    const value = parse(readFileSync(path, "utf8")).storage?.[field]
    if (typeof value !== "string" || !value.trim()) throw Error(`Missing storage.${field}: ${path}`)
    return resolve(dirname(path), value)
  }
  if (rootDefault) {
    env.HH_ROOT_DATABASE = locate("backend.toml", "conversation_root")
    env.HH_ROOT_CATALOG_DB ??= locate("backend.toml", "catalog_db")
  }
  if (chatDefault) {
    env.HH_CHAT_WORKSPACE_ROOT = locate("chat-workspace.toml", "workspace_db_directory")
    if (!existsSync(resolve(env.HH_CHAT_WORKSPACE_ROOT, "workspace.sqlite")))
      env.HH_CHAT_INITIAL_REPOSITORY ??= root
  }
  return env
}
