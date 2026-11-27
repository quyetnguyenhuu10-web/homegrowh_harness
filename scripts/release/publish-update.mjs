// Publish one verified unsigned internal NSIS release to the dedicated public
// release repository. Requires the GitHub CLI to be logged in on build machine.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const repository = "quyetnguyenhuu10-web/homegrowth-harness-release";
const root = fileURLToPath(new URL("../..", import.meta.url));
const index = process.argv.indexOf("--version");
const version = index >= 0 ? process.argv[index + 1] : undefined;
if (!version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version))
  throw Error("Usage: node scripts/release/publish-update.mjs --version 1.0.0 [--dry-run]");
const filename = `Homegrowth-Harness-Setup-${version}-win-x64.exe`;
const legacyFilename = `Homegrowh-Harness-Setup-${version}-win-x64.exe`;
const setup = resolve(root, "build/release-dist", filename);
const checksum = `${setup}.sha256`;
await stat(setup);
const text = (await readFile(checksum, "utf8")).trim();
const expected = /^([0-9a-fA-F]{64}) \*([^\\/\r\n]+)$/.exec(text);
if (!expected || expected[2] !== filename) throw Error("SHA-256 file does not match setup filename");
const digest = createHash("sha256");
for await (const bytes of createReadStream(setup)) digest.update(bytes);
if (digest.digest("hex") !== expected[1].toLowerCase())
  throw Error("Setup SHA-256 differs from the release checksum");
// Keep existing installed updaters working through this spelling transition.
const legacySetup = resolve(root, "build/release-dist", legacyFilename);
const legacyChecksum = `${legacySetup}.sha256`;
const legacyText = (await readFile(legacyChecksum, "utf8")).trim();
const legacyExpected = /^([0-9a-fA-F]{64}) \*([^\\/\r\n]+)$/.exec(legacyText);
if (!legacyExpected || legacyExpected[2] !== legacyFilename ||
    legacyExpected[1].toLowerCase() !== expected[1].toLowerCase())
  throw Error("Legacy compatibility checksum does not match canonical Setup");
const legacyDigest = createHash("sha256");
for await (const bytes of createReadStream(legacySetup)) legacyDigest.update(bytes);
if (legacyDigest.digest("hex") !== expected[1].toLowerCase())
  throw Error("Legacy compatibility Setup differs from canonical Setup");
const tag = `v${version}`;
if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify({ repository, tag, setup, checksum, legacySetup, legacyChecksum, verified: true }, null, 2));
  process.exit(0);
}
const args = ["release", "create", tag, setup, checksum, legacySetup, legacyChecksum, "--repo", repository,
  "--title", `Homegrowth Harness ${version}`,
  "--notes", `Bản cập nhật nội bộ Homegrowth Harness ${version}. Các asset Homegrowh chỉ để tương thích bộ cập nhật cũ.`];
if (version.includes("-")) args.push("--prerelease");
const response = await run("gh", args, { windowsHide: true, timeout: 10 * 60 * 1000,
  maxBuffer: 1024 * 1024 });
console.log(response.stdout);
console.log(`Published ${tag} with verified Setup and SHA-256 to ${repository}`);
