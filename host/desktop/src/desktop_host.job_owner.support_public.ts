import { existsSync } from "node:fs"
import { resolve } from "node:path"

/** One executable for all Host-owned Windows Jobs.
 * Development builds land in build/Debug to avoid linking into a live installed
 * executable; portable releases resolve the packaged runtime bin instead.
 */
export function desktopJobOwner(root: string): string {
  const development = resolve(root, "build/Debug/job_owner.exe")
  if (!process.env.HH_EXECUTABLE_DIR && existsSync(development)) return development
  const installed = process.env.HH_EXECUTABLE_DIR ??
    resolve(process.env.LOCALAPPDATA ?? root, "Programs/Homegrowh Harness/bin")
  // Dedicated installed filename: never overwrite job_owner.exe while CLI
  // Sessions still hold it open. Both binaries use the SAME native Job code.
  return resolve(installed, "job_owner_host.exe")
}
