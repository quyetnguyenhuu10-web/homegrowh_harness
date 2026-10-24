import vscodeIconsJson from "./vscode-icons.json";

type IconifyIconData = Readonly<{
  body: string;
  width?: number;
  height?: number;
}>;

type IconifyIconSet = Readonly<{
  width?: number;
  height?: number;
  icons: Readonly<Record<string, IconifyIconData>>;
}>;

// Vendored from @iconify-json/vscode-icons 1.2.70.
// Source artwork: https://github.com/vscode-icons/vscode-icons (MIT).
const iconSet = vscodeIconsJson as unknown as IconifyIconSet;
const iconUrlCache = new Map<string, string>();

const FILE_NAME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "package.json": "npm",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  ".npmrc": "npm",
  ".npmignore": "npm",
  ".gitignore": "git",
  ".gitattributes": "git",
  ".gitmodules": "git",
  "dockerfile": "docker",
  "compose.yml": "docker",
  "compose.yaml": "docker",
  "docker-compose.yml": "docker",
  "docker-compose.yaml": "docker",
  "readme": "markdown",
  "readme.md": "markdown",
  "license": "license",
  "license.md": "license",
  "license.txt": "license",
});

const EXTENSION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  js: "js",
  cjs: "js",
  mjs: "js",
  jsx: "reactjs",
  ts: "typescript",
  cts: "typescript",
  mts: "typescript",
  tsx: "reactts",
  htm: "html",
  html: "html",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  yml: "yaml",
  yaml: "yaml",
  py: "python",
  c: "c",
  h: "cheader",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  java: "java",
  go: "go",
  rs: "rust",
  ps1: "powershell",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  sql: "sql",
  xml: "xml",
  svg: "svg",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  ico: "image",
  txt: "text",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
});

const FOLDER_NAME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "node_modules": "node",
  lib: "library",
  src: "src",
  source: "src",
  sources: "src",
  test: "test",
  tests: "test",
  "__tests__": "test",
  docs: "docs",
  doc: "docs",
  documentation: "docs",
  dist: "dist",
  build: "build",
  out: "dist",
  ".git": "git",
  ".github": "github",
  ".vscode": "vscode",
  config: "config",
  configs: "config",
  configuration: "config",
  assets: "asset",
  asset: "asset",
  public: "public",
});

export function resolveVscodeIconsTreeIcon(
  name: string,
  isDirectory: boolean,
  expanded: boolean,
 ): string {
  const iconId = isDirectory
    ? resolveFolderIconId(name, expanded)
    : resolveFileIconId(name);
  return getIconDataUrl(iconId);
}

function resolveFolderIconId(name: string, expanded: boolean): string {
  const normalizedName = name.trim().toLocaleLowerCase("en-US");
  const sanitizedName = sanitizeIconName(normalizedName);
  const alias = FOLDER_NAME_ALIASES[normalizedName];
  const baseCandidates = uniqueStrings([
    alias ? `folder-type-${alias}` : "",
    sanitizedName ? `folder-type-${sanitizedName}` : "",
    resolveFolderPrefixCandidate(sanitizedName),
    "default-folder",
  ]);

  for (const baseId of baseCandidates) {
    if (expanded) {
      const openedId = `${baseId}-opened`;
      if (hasIcon(openedId)) return openedId;
    }
    if (hasIcon(baseId)) return baseId;
  }

  return expanded && hasIcon("default-folder-opened")
    ? "default-folder-opened"
    : "default-folder";
}

function resolveFileIconId(name: string): string {
  const normalizedName = name.trim().toLocaleLowerCase("en-US");
  const alias = FILE_NAME_ALIASES[normalizedName];
  const extension = readExtension(normalizedName);
  const extensionAlias = extension ? EXTENSION_ALIASES[extension] : undefined;
  const stem = normalizedName.replace(/\.[^.]+$/u, "");
  const sanitizedStem = sanitizeIconName(stem);

  const candidates = uniqueStrings([
    alias ? `file-type-${alias}` : "",
    resolveKnownFilePattern(normalizedName),
    extensionAlias ? `file-type-${extensionAlias}` : "",
    extension ? `file-type-${sanitizeIconName(extension)}` : "",
    sanitizedStem ? `file-type-${sanitizedStem}` : "",
    "default-file",
  ]);

  for (const iconId of candidates) {
    if (hasIcon(iconId)) return iconId;
  }
  return "default-file";
}

function resolveKnownFilePattern(fileName: string): string {
  if (/^\.oxlintrc(?:\..+)?$/u.test(fileName) ||
      /^\.oxlintignore$/u.test(fileName) ||
      /^oxlint\.config(?:\..+)?$/u.test(fileName)) {
    return "file-type-oxc";
  }
  if (/^vite\.config\./u.test(fileName)) return "file-type-vite";
  if (/^vitest\.config\./u.test(fileName)) return "file-type-vitest";
  if (/^jest\.config\./u.test(fileName)) return "file-type-jest";
  if (/^eslint\.config\./u.test(fileName) || fileName.startsWith(".eslintrc")) {
    return "file-type-eslint";
  }
  if (fileName.startsWith(".prettier") || fileName.startsWith("prettier.config.")) {
    return "file-type-prettier";
  }
  if (/^tsconfig(?:\..+)?\.json$/u.test(fileName)) return "file-type-tsconfig";
  if (/\.d\.(?:ts|cts|mts)$/u.test(fileName)) return "file-type-typescriptdef";
  if (/^electron(?:\.|-)/u.test(fileName)) return "file-type-electron";
  return "";
}

function resolveFolderPrefixCandidate(sanitizedName: string): string {
  if (!sanitizedName) return "";
  const prefixes: ReadonlyArray<readonly [string, string]> = [
    ["dist-", "dist"],
    ["build-", "build"],
    ["test-", "test"],
    ["tests-", "test"],
    ["src-", "src"],
    ["source-", "src"],
    ["doc-", "docs"],
    ["docs-", "docs"],
    ["config-", "config"],
    ["asset-", "asset"],
    ["data-", "db"],
  ];
  const match = prefixes.find(([prefix]) => sanitizedName.startsWith(prefix));
  return match ? `folder-type-${match[1]}` : "";
}

function readExtension(fileName: string): string {
  const index = fileName.lastIndexOf(".");
  if (index < 0 || index === fileName.length - 1) return "";
  return fileName.slice(index + 1);
}

function sanitizeIconName(value: string): string {
  return value
    .replace(/^\.+/u, "")
    .replace(/[_\s.]+/gu, "-")
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
}

function hasIcon(iconId: string): boolean {
  return Boolean(iconId && iconSet.icons[iconId]);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function getIconDataUrl(iconId: string): string {
  const cached = iconUrlCache.get(iconId);
  if (cached) return cached;

  const icon = iconSet.icons[iconId] ?? iconSet.icons["default-file"];
  if (!icon) return "";
  const width = icon.width ?? iconSet.width ?? 32;
  const height = icon.height ?? iconSet.height ?? 32;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">${icon.body}</svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  iconUrlCache.set(iconId, url);
  return url;
}
