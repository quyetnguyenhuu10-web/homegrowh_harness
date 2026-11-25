import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import { sourceRoot } from "./audit.mjs";

const exec = promisify(execFile);
const overlaySource = resolve(sourceRoot, "tests/cursor_preview_win/ripple_overlay");
const releaseBase = resolve(sourceRoot, "build/release-dist");
function within(root, path) {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Publish native-cursor overlay self-contained, isolated from the source tree.
 * This is release infrastructure only, not a change to native/TypeScript code.
 */
export async function publishOverlay(releaseRoot) {
  const destination = resolve(releaseRoot, "resources/runtime/bin/computer_use_overlay");
  if (!within(releaseBase, releaseRoot) || !within(releaseRoot, destination))
    throw new Error("Overlay output must be inside a release staging directory");
  // Explicit offline reuse of a previously verified self-contained release binary.
  // Never treat a missing SDK/network dependency as an implicit success/fallback.
  const previous = process.env.HH_RELEASE_PREBUILT_OVERLAY_STAGE;
  if (previous) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(previous))
      throw new Error("Invalid prebuilt overlay stage name");
    const previousRoot = resolve(releaseBase, previous);
    if (!within(releaseBase, previousRoot) || previousRoot === resolve(releaseRoot))
      throw new Error("Prebuilt overlay stage must be a different release directory");
    const manifest = JSON.parse(await readFile(join(previousRoot, "distribution-manifest.json"), "utf8"));
    if (manifest.distribution !== "portable-preview" || manifest.platform !== "win32-x64"
      || !/^[0-9a-f]{64}$/.test(manifest.criticalSha256?.overlay ?? ""))
      throw new Error("Prebuilt overlay does not have a trusted staging checksum");
    const previousDir = join(previousRoot, "resources/runtime/bin/computer_use_overlay");
    const previousExe = join(previousDir, "RippleOverlay.exe");
    const checksum = createHash("sha256");
    for await (const chunk of createReadStream(previousExe)) checksum.update(chunk);
    if (checksum.digest("hex") !== manifest.criticalSha256.overlay)
      throw new Error("Prebuilt overlay checksum does not match its stage manifest");
    const size = (await stat(previousExe)).size;
    if (size < 1024 * 1024) throw new Error("Prebuilt overlay is not self-contained");
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });
    await copyFile(previousExe, join(destination, "RippleOverlay.exe"));
    await copyFile(join(previousDir, "LICENSE-DshCu-MIT.txt"), join(destination, "LICENSE-DshCu-MIT.txt"));
    return { exe: join(destination, "RippleOverlay.exe"), bytes: size, reusedFrom: previous };
  }
  const scratch = join(releaseBase, `.overlay-isolated-${randomUUID()}`);
  const source = join(scratch, "src");
  const upstream = join(source, "upstream_dsh");
  try {
    await mkdir(upstream, { recursive: true });
    for (const entry of await readdir(overlaySource, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:cs|csproj)$/.test(entry.name))
        await copyFile(join(overlaySource, entry.name), join(source, entry.name));
    }
    for (const entry of await readdir(join(overlaySource, "upstream_dsh"), { withFileTypes: true })) {
      if (entry.isFile() && (/\.cs$/.test(entry.name) || entry.name === "LICENSE"))
        await copyFile(join(overlaySource, "upstream_dsh", entry.name), join(upstream, entry.name));
    }
    // Stage contains an existing framework-dependent binary copied from the
    // installed runtime. Replace it only inside this isolated staging tree.
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });
    await exec("dotnet", ["publish", join(source, "RippleOverlay.csproj"),
      "-c", "Release", "-r", "win-x64", "--self-contained", "true",
      "-p:PublishSingleFile=true", "-p:PublishTrimmed=false", "-p:DebugType=none",
      "-o", destination, "--nologo", "--verbosity", "quiet"],
    { windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
    await copyFile(join(upstream, "LICENSE"), join(destination, "LICENSE-DshCu-MIT.txt"));
    const exe = join(destination, "RippleOverlay.exe");
    if ((await stat(exe)).size < 1024 * 1024)
      throw new Error("Expected self-contained overlay executable");
    return { exe, bytes: (await stat(exe)).size };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
  }
}
