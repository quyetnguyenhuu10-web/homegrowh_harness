import vscodeIconsJson from "./vscode-icons.json";
import associationsJson from "./vscode-icon-associations.json";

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

type IconAssociations = Readonly<{
  fileNames: Readonly<Record<string, string>>;
  fileExtensions: Readonly<Record<string, string>>;
  languageNames: Readonly<Record<string, string>>;
  languageExtensions: Readonly<Record<string, string>>;
  folderNames: Readonly<Record<string, string>>;
}>;

// Artwork is vendored from @iconify-json/vscode-icons 1.2.70 (vscode-icons).
// Association data is generated from upstream vscode-icons' official manifests.
// Neither rendering nor the normal offline build accesses the network.
const iconSet = vscodeIconsJson as IconifyIconSet;
const associations = associationsJson as IconAssociations;
const iconUrlCache = new Map<string, string>();

/** Shared by Git Explorer, Open File and the Chat Workspace folder picker. */
export function resolveVscodeIconsTreeIcon(
  name: string,
  isDirectory: boolean,
  expanded: boolean,
): string {
  const basename = name.trim().replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1)?.toLocaleLowerCase("en-US") ?? "";
  const iconId = isDirectory
    ? resolveFolderIconId(basename, expanded)
    : resolveFileIconId(basename);
  return getIconDataUrl(iconId);
}

function resolveFolderIconId(name: string, expanded: boolean): string {
  const declared = associations.folderNames[name] ?? folderPrefixAssociation(name);
  const literal = `folder-type-${sanitizeIconName(name)}`;
  const selected = declared && hasIcon(declared)
    ? declared
    : hasIcon(literal) ? literal : "default-folder";
  if (expanded && hasIcon(`${selected}-opened`)) return `${selected}-opened`;
  return selected === "default-folder" && expanded && hasIcon("default-folder-opened")
    ? "default-folder-opened" : selected;
}

function folderPrefixAssociation(name: string): string | undefined {
  // Preserve useful family names like build-cache or src-generated without a
  // separately maintained list of accepted prefixes. Longest prefix wins.
  for (let index = name.length - 1; index > 0; index--) {
    if (!"-_.".includes(name[index])) continue;
    const icon = associations.folderNames[name.slice(0, index)];
    if (hasIcon(icon)) return icon;
  }
  return undefined;
}

function resolveFileIconId(name: string): string {
  // VS Code's precedence: exact filename before any extension/language match.
  for (const exact of [associations.fileNames[name], associations.languageNames[name]]) {
    if (hasIcon(exact)) return exact;
  }
  // Compatibility with the existing Oxlint rule: the vendored theme artwork
  // predates upstream mappings for these filename variants.
  if (/^(?:\.oxlintrc(?:\..+)?|\.oxlintignore|oxlint\.config(?:\..+)?)$/u.test(name) &&
      hasIcon("file-type-oxc")) return "file-type-oxc";

  const suffixes = extensionSuffixes(name);
  for (const suffix of suffixes) {
    const selected = associations.fileExtensions[suffix];
    if (hasIcon(selected)) return selected;
  }
  // Assets may contain an extension whose upstream association was removed or
  // never declared. Match only the actual extension; never guess from the stem.
  for (const suffix of suffixes) {
    const literal = `file-type-${sanitizeIconName(suffix)}`;
    if (hasIcon(literal)) return literal;
  }
  for (const suffix of suffixes) {
    const selected = associations.languageExtensions[suffix];
    if (hasIcon(selected)) return selected;
  }
  // Extensionless files can still have a correspondingly named icon in the set.
  if (!name.includes(".")) {
    const literal = `file-type-${sanitizeIconName(name)}`;
    if (hasIcon(literal)) return literal;
  }
  return "default-file";
}

function extensionSuffixes(name: string): string[] {
  const suffixes: string[] = [];
  // Dotfiles such as .gitignore are filenames, not the extension "gitignore".
  for (let dot = name.indexOf(".", name.startsWith(".") ? 1 : 0);
    dot >= 0; dot = name.indexOf(".", dot + 1)) {
    if (dot + 1 < name.length) suffixes.push(name.slice(dot + 1));
  }
  return suffixes;
}

function sanitizeIconName(value: string): string {
  return value.replace(/^\.+/u, "").replace(/[_\s.]+/gu, "-")
    .replace(/[^a-z0-9-]+/gu, "-").replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
}

function hasIcon(iconId: string | undefined): iconId is string {
  return Boolean(iconId && iconSet.icons[iconId]);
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
