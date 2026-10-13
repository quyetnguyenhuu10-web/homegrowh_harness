import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const requireFromRoot = createRequire(new URL("../../package.json", import.meta.url));
// TypeScript 7 exposes a native compiler without the legacy ts.createSourceFile API.
// Babel's TypeScript parser provides stable syntax-only traversal for this guard.
let babel;
try { babel = requireFromRoot("@babel/parser"); }
catch { babel = createRequire(new URL("../../host/cli/package.json", import.meta.url))("@babel/parser"); }
const { parse } = babel;
const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".cpp", ".cc", ".c", ".h", ".hpp"]);
const EXCLUDES = new Set(["node_modules", "dist", "build", ".git", "out", ".deps"]);
const PACKAGE_ALIASES = new Map([
  ["@hh/ipc-client", "lib/ipc-client"],
  ["@hh/tools", "package/tools"],
  ["@hh/plugin-loader", "package/plugin_loader"],
  ["@hh/tui", "plugins/tui"],
  ["@hh/database-plugin", "plugins/database"],
  ["@hh/session-api", "plugins/session-api"],
]);

function* sourceFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDES.has(item.name) || item.isSymbolicLink()) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) yield* sourceFiles(full);
    else if (item.isFile() && EXTENSIONS.has(path.extname(item.name))) yield full;
  }
}

function ownerOf(root, file) {
  const relative = path.relative(root, file).split(path.sep);
  if (relative[0] === "lib" && relative.length >= 3) return `lib/${relative[1]}`;
  if (relative[0] === "plugins" && relative.length >= 3) return `plugins/${relative[1]}`;
  if (relative[0] === "package" && relative.length >= 3) return `package/${relative[1]}`;
  if (relative[0] === "host" && relative.length >= 3) return `host/${relative[1]}`;
  return null;
}

function references(file) {
  const source = fs.readFileSync(file, "utf8");
  if ([".c", ".cc", ".cpp", ".h", ".hpp"].includes(path.extname(file))) {
    return [...source.matchAll(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm)]
      .map((m) => ({ specifier: m[1], line: source.slice(0, m.index).split(/\r?\n/).length }));
  }
  const tree = parse(source, { sourceType: "unambiguous", plugins: ["typescript", "jsx"], errorRecovery: false });
  const found = [];
  const add = (literal) => {
    if (literal && literal.type === "StringLiteral") {
      found.push({ specifier: literal.value, line: literal.loc?.start.line ?? 1 });
    }
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)) add(node.source);
    if (node.type === "CallExpression" && node.arguments?.length === 1) {
      if (node.callee?.type === "Import"
        || (node.callee?.type === "Identifier" && node.callee.name === "require")) add(node.arguments[0]);
    }
    if (node.type === "ImportExpression") add(node.source);
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "comments" || key === "extra" || key === "tokens" || key === "errors") continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") visit(child);
      } else if (value && typeof value.type === "string") {
        visit(value);
      }
    }
  };
  visit(tree);
  return found;
}

function packageNames(root) {
  const aliases = new Map(PACKAGE_ALIASES);
  for (const family of ["lib", "plugins", "package", "host"]) {
    const base = path.join(root, family);
    if (!fs.existsSync(base)) continue;
    for (const item of fs.readdirSync(base, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const file = path.join(base, item.name, "package.json");
      if (!fs.existsSync(file)) continue;
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof manifest.name === "string" && manifest.name)
        aliases.set(manifest.name, `${family}/${item.name}`);
    }
  }
  return aliases;
}

function targetOwner(root, sourceFile, specifier, aliases) {
  const alias = [...aliases].find(([name]) => specifier === name || specifier.startsWith(name + "/"));
  if (alias) return alias[1];
  if (specifier.startsWith(".")) return ownerOf(root, path.resolve(path.dirname(sourceFile), specifier));
  const normalized = specifier.replaceAll("\\", "/");
  const explicit = normalized.match(/(?:^|\/)(lib|host|plugins|package)\/([^/]+)/);
  if (explicit) return `${explicit[1]}/${explicit[2]}`;
  return null;
}

export function checkOwnership(root = DEFAULT_ROOT) {
  const violations = [];
  let checked = 0;
  const aliases = packageNames(root);
  for (const family of ["lib", "plugins", "package", "host"]) {
    for (const file of sourceFiles(path.join(root, family))) {
      const owner = ownerOf(root, file);
      if (!owner) continue;
      checked++;
      // Integration tests intentionally cross layers to verify wire contracts.
      // These imports must not become production dependencies.
      const isTest = /(?:^|[\\/])(?:tests?|__tests__)(?:[\\/])/.test(path.relative(root, file));
      for (const { specifier, line } of references(file)) {
        const target = targetOwner(root, file, specifier, aliases);
        if (!target || target === owner) continue;
        let code = null;
        if (owner.startsWith("lib/") && target.startsWith("lib/")) code = "LIB_DEPENDS_ON_LIB";
        else if (!isTest && owner.startsWith("lib/") && /^(host|plugins|package)\//.test(target)) code = "LIB_DEPENDS_ON_UPPER_LAYER";
        else if (!isTest && owner === "plugins/tui" && /^(host|package\/sessions|plugins\/(database|session-api))/.test(target)) code = "UI_DEPENDS_ON_DOMAIN";
        else if (!isTest && ["package/sessions", "package/sessions_v2"].includes(owner) && /^(host|plugins)\//.test(target)) code = "SESSION_DEPENDS_ON_HOST_OR_PLUGIN";
        if (code) violations.push({ code, file: path.relative(root, file).replaceAll("\\", "/"), line, owner, target, specifier });
      }
    }
  }
  // Build-system dependencies are a separate channel from source includes.
  const libDir = path.join(root, "lib");
  if (fs.existsSync(libDir)) {
    const names = new Set(fs.readdirSync(libDir, { withFileTypes: true }).filter((v) => v.isDirectory()).map((v) => v.name));
    for (const owner of names) {
      const cmake = path.join(libDir, owner, "CMakeLists.txt");
      if (!fs.existsSync(cmake)) continue;
      const content = fs.readFileSync(cmake, "utf8").replace(/#[^\n]*/g, "");
      for (const match of content.matchAll(/target_link_libraries\s*\(\s*([\w-]+)([\s\S]*?)\)/g)) {
        for (const dep of match[2].match(/\b[\w-]+(?:::[\w-]+)?\b/g) ?? []) {
          const name = dep.split("::")[0];
          if (name !== owner && names.has(name)) {
            violations.push({ code: "CMAKE_LIB_DEPENDS_ON_LIB", file: `lib/${owner}/CMakeLists.txt`,
              line: content.slice(0, match.index).split("\n").length, owner: `lib/${owner}`, target: `lib/${name}`, specifier: dep });
          }
        }
      }
    }
  }
  return { checked, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT;
  const { checked, violations } = checkOwnership(root);
  for (const v of violations) console.error(`FAIL ${v.code}: ${v.file}:${v.line} (${v.owner} -> ${v.target}; ${v.specifier})`);
  console.log(`ownership: ${checked} files, ${violations.length} violation(s)`);
  if (violations.length) process.exitCode = 1;
}
