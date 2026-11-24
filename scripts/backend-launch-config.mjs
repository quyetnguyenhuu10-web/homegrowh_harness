import { resolve } from "node:path"

// Preserve the original single-installation override contract, while allowing
// separate deployments to declare independent runtime and protocol locations.
export function backendLaunchConfig(root, env) {
  const rootInstallation = resolve(root, env.HH_ROOT_INSTALLATION ?? "backend/rust/root-backend")
  const chatInstallation = resolve(root, env.HH_CHAT_APP_ROOT ?? "package/chat-workspace/rust/standalone")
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
