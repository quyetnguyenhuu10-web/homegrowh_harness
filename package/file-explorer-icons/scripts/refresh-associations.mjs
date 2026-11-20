// Refresh the OFFLINE icon-name associations from vscode-icons' own manifest.
// This is a maintainer-only operation; production builds and the UI do not fetch.
// Usage: node scripts/refresh-associations.mjs [--upstream-dir PATH] [--revision REF]
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

const root = fileURLToPath(new URL("..", import.meta.url));
const iconSet = JSON.parse(await readFile(resolve(root, "vscode-icons.json"), "utf8")).icons;
const args = process.argv.slice(2);
const option = key => {
  const index = args.indexOf(key);
  return index === -1 ? undefined : args[index + 1];
};
const upstreamDir = option("--upstream-dir");
const revision = option("--revision") ?? "master";
if (!/^[a-zA-Z0-9._-]+$/.test(revision)) throw Error("Invalid upstream revision");

async function load(name) {
  if (upstreamDir) return readFile(resolve(upstreamDir, name), "utf8");
  const url = `https://raw.githubusercontent.com/vscode-icons/vscode-icons/${revision}/src/iconsManifest/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

function exportedObject(source, filename, name) {
  const tree = parse(source, { sourceType: "module", plugins: ["typescript"], sourceFilename: filename });
  for (const statement of tree.program.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const variable of declaration.declarations) {
      const initializer = variable.init?.type === "TSSatisfiesExpression"
        ? variable.init.expression : variable.init;
      if (variable.id.type === "Identifier" && variable.id.name === name &&
          initializer?.type === "ObjectExpression") {
        return initializer;
      }
    }
  }
  throw Error(`Missing ${name} object in ${filename}`);
}

function member(object, name) {
  if (object?.type !== "ObjectExpression") return undefined;
  for (const property of object.properties) {
    if (property.type === "ObjectProperty" && !property.computed &&
        (property.key.name ?? property.key.value) === name) return property.value;
  }
  return undefined;
}

function strings(expression) {
  if (!expression) return [];
  if (expression.type === "StringLiteral") return [expression.value];
  if (expression.type !== "ArrayExpression") throw Error(`Expected string array: ${expression.type}`);
  return expression.elements.flatMap(value => strings(value));
}

const languagesRoot = exportedObject(await load("languages.ts"), "languages.ts", "languages");
const languages = new Map();
for (const entry of languagesRoot.properties) {
  if (entry.type !== "ObjectProperty" || entry.key.type !== "Identifier") continue;
  languages.set(entry.key.name, {
    extensions: strings(member(entry.value, "knownExtensions")),
    filenames: strings(member(entry.value, "knownFilenames")),
  });
}

function languagesOf(expression) {
  if (!expression) return [];
  if (expression.type !== "ArrayExpression") throw Error("Expected language list");
  const matching = [];
  for (const entry of expression.elements) {
    if (entry?.type !== "MemberExpression" || entry.object.type !== "Identifier" ||
        entry.object.name !== "languages" || entry.property.type !== "Identifier")
      throw Error(`Unsupported language entry: ${entry?.type}`);
    if (!languages.has(entry.property.name)) throw Error(`Missing language ${entry.property.name}`);
    matching.push({ key: entry.property.name, ...languages.get(entry.property.name) });
  }
  return matching;
}

const assets = new Set(Object.keys(iconSet));
const associations = {
  source: `vscode-icons/vscode-icons@${revision}`,
  fileNames: {},
  fileExtensions: {},
  languageExtensions: {},
  languageNames: {},
  folderNames: {},
};
const ignored = new Set();
const normalize = value => value.toLowerCase();
const scoredLanguages = new Map();
function add(map, key, id) {
  const normalized = normalize(key.trim());
  if (normalized && !normalized.includes("/") && !normalized.includes("\\") &&
      !Object.hasOwn(map, normalized)) map[normalized] = id;
}
function iconId(type, value) {
  const canonical = value.replaceAll("_", "-");
  const candidates = [canonical];
  // The upstream theme's preferred artwork can be newer than the vendored
  // Iconify snapshot; use an available original rather than dropping its rules.
  if (canonical.endsWith("-official")) candidates.push(canonical.slice(0, -9));
  for (const suffix of candidates) {
    const id = `${type}-type-${suffix}`;
    if (assets.has(id)) return id;
  }
  ignored.add(`${type}-type-${canonical}`);
  return undefined;
}

function addLanguage(mapName, extension, id, languageKey) {
  const key = normalize(extension.trim());
  if (!key || key.includes("/") || key.includes("\\")) return;
  const canonical = id.slice("file-type-".length);
  // An extension can be listed by many language-specific plugins (e.g. yml).
  // Prefer the generic language/icon's self-description, not source order.
  const score = (canonical === key ? 20 : 0)
    + (canonical === languageKey ? 10 : 0)
    + (key.endsWith("x") && languageKey.endsWith("react") ? 8 : 0)
    + (canonical.includes(key) && key.length > 2 ? 2 : 0);
  const target = scoredLanguages.get(mapName) ?? new Map();
  scoredLanguages.set(mapName, target);
  const previous = target.get(key);
  if (!previous || score > previous.score) target.set(key, { id, score });
}

const fileRoot = exportedObject(await load("supportedExtensions.ts"), "supportedExtensions.ts", "extensions");
const folderRoot = exportedObject(await load("supportedFolders.ts"), "supportedFolders.ts", "extensions");
function supported(root) {
  const items = member(root, "supported");
  if (!items || items.type !== "ArrayExpression") throw Error("Missing supported icons");
  return items.elements;
}
for (const item of supported(fileRoot)) {
  if (item?.type !== "ObjectExpression" || member(item, "disabled")?.value === true) continue;
  const name = strings(member(item, "icon"))[0];
  if (!name) throw Error(`Missing file icon id: ${item.type}`);
  const id = iconId("file", name);
  if (!id) continue;
  const filename = member(item, "filename")?.value === true;
  for (const extension of strings(member(item, "extensions"))) {
    add(filename ? associations.fileNames : associations.fileExtensions, extension, id);
  }
  for (const language of languagesOf(member(item, "languages"))) {
    for (const ext of language.extensions)
      addLanguage("languageExtensions", ext, id, language.key);
    for (const filename of language.filenames)
      addLanguage("languageNames", filename, id, language.key);
  }
  // Upstream's filenamesGlob + extensionsGlob defines *concrete* combinations
  // like astro.config.{js,ts}; expand them at generation time, not per render.
  const globs = strings(member(item, "filenamesGlob"));
  const suffixes = strings(member(item, "extensionsGlob"));
  for (const base of globs) {
    if (suffixes.length === 0) add(associations.fileNames, base, id);
    else for (const suffix of suffixes)
      add(associations.fileNames, `${base}.${suffix.replace(/^\./, "")}`, id);
  }
}
for (const item of supported(folderRoot)) {
  if (item?.type !== "ObjectExpression" || member(item, "disabled")?.value === true) continue;
  const name = strings(member(item, "icon"))[0];
  if (!name) throw Error(`Missing folder icon id: ${item.type}`);
  const id = iconId("folder", name);
  if (!id) continue;
  for (const folder of strings(member(item, "extensions"))) add(associations.folderNames, folder, id);
}
for (const [key, candidate] of scoredLanguages) {
  for (const [name, match] of candidate) associations[key][name] = match.id;
}
for (const key of ["fileNames", "fileExtensions", "languageExtensions", "languageNames", "folderNames"])
  associations[key] = Object.fromEntries(Object.entries(associations[key]).sort(([a], [b]) => a.localeCompare(b, "en")));
const counts = Object.fromEntries(["fileNames", "fileExtensions", "languageExtensions", "languageNames", "folderNames"]
  .map(key => [key, Object.keys(associations[key]).length]));
if (counts.fileNames < 200 || counts.fileExtensions < 400 || counts.folderNames < 150)
  throw Error(`Refusing incomplete upstream icon manifest: ${JSON.stringify(counts)}`);
await writeFile(resolve(root, "vscode-icon-associations.json"), `${JSON.stringify(associations, null, 2)}\n`);
console.log(JSON.stringify({ ok: true, source: associations.source, counts, unsupportedArtworks: ignored.size }));
