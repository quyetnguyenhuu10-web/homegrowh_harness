import { resolve } from "node:path"

/** CMake's HH_EXECUTABLE_DIR is the only production binary destination. */
export function installedBinDirectory() {
  if (process.env.HH_EXECUTABLE_DIR) return resolve(process.env.HH_EXECUTABLE_DIR)
  if (process.platform === "win32") {
    if (!process.env.LOCALAPPDATA)
      throw new Error("LOCALAPPDATA is required to locate the Homegrowh Harness installation")
    return resolve(process.env.LOCALAPPDATA, "Programs", "Homegrowh Harness", "bin")
  }
  return resolve(import.meta.dirname, "../executable")
}

export const installedExecutable = name => resolve(installedBinDirectory(), name)
export const installedRuntimeConfig = () => resolve(installedBinDirectory(), "../configs/runtimev2.toml")
