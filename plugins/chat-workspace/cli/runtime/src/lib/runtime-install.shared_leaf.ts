// @shared-leaf-reason: Independent CLI configuration parsers, credential, lock,
// database and terminal adapters must all locate the same native install and
// installed runtime config without depending on another private CLI adapter.
// @shared-leaf-alternatives: Reimplementing per adapter would diverge in
// HH_EXECUTABLE_DIR/LOCALAPPDATA and executable path resolution; pushing path
// discovery through the CLI main public entry would create a runtime cycle.
import { resolve } from "node:path"

/** Same per-user native installation as CMake's HH_EXECUTABLE_DIR. */
export function installedBinDirectory(): string {
  if (process.env.HH_EXECUTABLE_DIR) return resolve(process.env.HH_EXECUTABLE_DIR)
  if (process.platform === "win32") {
    if (!process.env.LOCALAPPDATA)
      throw new Error("LOCALAPPDATA is required to locate the Homegrowh Harness installation")
    return resolve(process.env.LOCALAPPDATA, "Programs/Homegrowh Harness/bin")
  }
  return resolve(import.meta.dir, "../../../../../../executable")
}

export const installedExecutable = (name: string): string => resolve(installedBinDirectory(), name)
export const installedRuntimeConfig = (): string => process.platform === "win32"
  ? resolve(installedBinDirectory(), "../configs/runtimev2.toml")
  : resolve(import.meta.dir, "../../../../../../configs/runtimev2.toml")
