import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

// Explicit build input: use the licensed Visual Studio REDIST directory, never
// arbitrary DLLs from System32. App-local deployment keeps Setup per-user/offline.
export async function bundleVcRuntime(stage, redist = process.env.HH_RELEASE_VC_REDIST) {
  if (!redist) throw new Error("Set HH_RELEASE_VC_REDIST to the x64 Microsoft.VC14x.CRT REDIST directory");
  const source = resolve(redist);
  const files = (await readdir(source)).filter(name => /\.dll$/i.test(name));
  for (const name of ["msvcp140.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
    if (!files.some(file => file.toLowerCase() === name)) throw new Error(`Missing VC runtime: ${name}`);
  }
  // Check PE architecture before writing anything; an x86 CRT cannot serve x64.
  for (const name of files) {
    const bytes = await readFile(join(source, name));
    const pe = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : bytes.length;
    if (bytes.toString("ascii", 0, 2) !== "MZ" || pe + 6 > bytes.length ||
        bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664)
      throw new Error(`Expected an x64 PE redistributable DLL: ${name}`);
  }
  for (const target of [stage, join(stage, "resources/runtime/bin"), join(stage, "resources/runtime/bin/node"),
    join(stage, "resources/app/bin"), join(stage, "resources/app/session-backend/bin")]) {
    await mkdir(target, { recursive: true });
    for (const name of files) await copyFile(join(source, name), join(target, name));
  }
  return { deployment: "app-local", architecture: "x64", files: files.sort(),
    license: "https://learn.microsoft.com/en-us/visualstudio/releases/2019/redistribution" };
}
