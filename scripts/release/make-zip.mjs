import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { sourceRoot } from "./audit.mjs";

const flag = process.argv.indexOf("--name");
const name = flag < 0 ? "win-x64-portable" : process.argv[flag + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid release stage name");
const parent = resolve(sourceRoot, "build/release-dist");
const directory = join(parent, name);
const manifest = JSON.parse(await readFile(join(directory, "distribution-manifest.json"), "utf8"));
if (manifest.distribution !== "portable-preview" || manifest.platform !== "win32-x64")
  throw new Error("Not a verified Windows portable staging directory");
const output = join(parent, `Homegrowth-Harness-${name}.zip`);
if (existsSync(output)) throw new Error(`Archive already exists, refusing overwrite: ${output}`);
const run = promisify(execFile);
await run("tar.exe", ["-a", "-c", "-f", output, "-C", parent, name],
  { windowsHide: true, timeout: 20 * 60 * 1000, maxBuffer: 1024 * 1024 });
const hash = createHash("sha256");
for await (const bytes of createReadStream(output)) hash.update(bytes);
const checksum = hash.digest("hex");
await writeFile(`${output}.sha256`, `${checksum} *${basename(output)}\n`, { flag: "wx" });
console.log(JSON.stringify({ ok: true, output, sha256: checksum }, null, 2));
