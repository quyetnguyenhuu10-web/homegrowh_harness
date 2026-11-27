import { existsSync, readFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { appPackages } from "./audit.mjs";

const defaultAppRoot = resolve(import.meta.dirname, "../../build/release-dist/win-x64-portable/resources/app");
const consumerRoots = [".", "host/desktop", ...appPackages];
// Some extension modules use these as implicit runtime dependencies without a
// direct package.json dependency declaration. Retain them until the package
// manifests are fixed (outside this distribution-only task).
const extraRuntimeModules = ["ajv", "cbor-x", "smol-toml", "react", "react-dom", "esbuild"];
const inside = (root, target) => {
  const r = relative(root, target);
  return r === "" || r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

function packageAt(appRoot, from, name) {
  if (!/^(@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(name))
    throw new Error(`Invalid npm package name: ${name}`);
  for (let dir = from; inside(appRoot, dir); dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", ...name.split("/"));
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === appRoot) break;
  }
  return null;
}

function manifest(path) {
  return JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
}

export function productionModuleClosure(appRoot = defaultAppRoot) {
  const wanted = new Set();
  const missing = new Set();
  const queue = [];
  function enqueue(owner, dependency, required = true) {
    const found = packageAt(appRoot, owner, dependency);
    if (found && !wanted.has(found)) {
      wanted.add(found);
      queue.push(found);
    } else if (!found && required) missing.add(`${relative(appRoot, owner)} -> ${dependency}`);
  }
  for (const consumer of consumerRoots) {
    const path = resolve(appRoot, consumer);
    if (!existsSync(join(path, "package.json"))) continue;
    const pkg = manifest(path);
    for (const dependency of Object.keys(pkg.dependencies ?? {})) {
      // Terminal's build resolves these exact offline artifacts rather than
      // npm imports. node-addon-api is a header-only build dependency of the
      // already compiled node-pty, not a target-machine requirement.
      const vendored = consumer === "plugins/terminal" ? {
        "node-pty": ["third_party/node-pty/package.json", "third_party/node-pty/lib/index.js",
          "third_party/node-pty/prebuilds/win32-x64/conpty.node"],
        "@xterm/xterm": ["third_party/xterm/package.json", "dist/embedded.js"],
        "@xterm/addon-fit": ["third_party/addon-fit/package.json", "dist/embedded.js"],
      }[dependency] : undefined;
      if (vendored) {
        for (const artifact of vendored)
          if (!existsSync(join(path, artifact))) missing.add(`${consumer} -> vendored ${artifact}`);
      } else enqueue(path, dependency);
    }
    for (const dependency of Object.keys(pkg.optionalDependencies ?? {})) enqueue(path, dependency, false);
  }
  // A release supports agent-approved hot rebuilding of its extensions. Keep
  // the Node-compatible compiler with the Host and the Git extension instead
  // of pruning it as a developer-only dependency.
  for (const consumer of ["host/desktop", "plugins/github"]) {
    const directory = resolve(appRoot, consumer);
    if (existsSync(join(directory, "package.json"))) enqueue(directory, "esbuild");
  }
  // Browser keeps its development Electron runner, not the packaged Host EXE.
  enqueue(resolve(appRoot, "host/desktop"), "electron");
  for (const dependency of extraRuntimeModules) enqueue(appRoot, dependency);
  for (let i = 0; i < queue.length; i++) {
    const path = queue[i];
    const pkg = manifest(path);
    for (const dependency of Object.keys(pkg.dependencies ?? {})) enqueue(path, dependency);
    for (const dependency of Object.keys(pkg.optionalDependencies ?? {})) enqueue(path, dependency, false);
    for (const dependency of Object.keys(pkg.peerDependencies ?? {}))
      enqueue(path, dependency, false);
  }
  return { wanted, missing: [...missing].sort() };
}

export async function trimModules({ plan = false, appRoot = defaultAppRoot, includeOrphans = false } = {}) {
  if (!existsSync(join(appRoot, "bootstrap.cjs")))
    throw new Error("No staged distribution found. Run npm run release:stage first");
  const { wanted, missing } = productionModuleClosure(appRoot);
  if (missing.length) throw new Error(`Unresolved production dependencies:\n${missing.join("\n")}`);
  const removals = [];
  // Every nested node_modules has independent dependency resolution. A package
  // is removable only when its exact installed location is absent from the
  // graph, so conflicting nested versions remain isolated.
  async function traverse(folder) {
    const nm = join(folder, "node_modules");
    if (!(await stat(nm).catch(() => null))?.isDirectory()) return;
    for (const entry of await readdir(nm, { withFileTypes: true })) {
      if (entry.name === ".bin") {
        removals.push(join(nm, entry.name));
        continue;
      }
      const scope = entry.name.startsWith("@");
      const packages = scope
        ? (await readdir(join(nm, entry.name))).map(name => join(nm, entry.name, name))
        : [join(nm, entry.name)];
      for (const target of packages) {
        if (!existsSync(join(target, "package.json"))) {
          // Explicit recovery of a partially removed package: required
          // manifests have already been checked by the dependency closure.
          if (includeOrphans && /^[A-Za-z0-9_.-]+$/.test(target.split(sep).at(-1))
              && !target.split(sep).at(-1).startsWith(".")
              && (await stat(target).catch(() => null))?.isDirectory())
            removals.push(target);
          continue;
        }
        if (!wanted.has(target)) removals.push(target);
        else await traverse(target);
      }
    }
  }
  for (const consumer of consumerRoots) await traverse(resolve(appRoot, consumer));
  // Root modules may not have an owning app package; include them in traverse.
  await traverse(appRoot);
  const unique = [...new Set(removals)];
  if (!plan) {
    for (const path of unique) {
      if (!inside(appRoot, path) || !relative(appRoot, path).split(sep).includes("node_modules"))
        throw new Error(`Refusing unsafe prune path: ${path}`);
      await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
  return { plan, retainedModuleLocations: wanted.size, removableModuleLocations: unique.length,
    ...(plan ? { removalPaths: unique } : {}),
    firstRemovals: unique.slice(0, 12).map(path => relative(appRoot, path)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  trimModules({ plan: process.argv.includes("--plan") })
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
