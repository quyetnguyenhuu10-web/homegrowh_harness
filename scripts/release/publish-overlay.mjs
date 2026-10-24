import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import { sourceRoot } from "./audit.mjs";

const exec = promisify(execFile);
const overlaySource = resolve(sourceRoot, "tests/cursor_preview_win/ripple_overlay");
const releaseBase = resolve(sourceRoot, "release-dist");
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
