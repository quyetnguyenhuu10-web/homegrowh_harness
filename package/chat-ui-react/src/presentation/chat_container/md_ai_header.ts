const TEXT_LANGUAGE_IDS = new Set(["plain", "plaintext", "text", "txt"]);

const LANGUAGE_LABEL_BY_ID: Record<string, string> = {
  bat: "Batch",
  bash: "Bash",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  csv: "CSV",
  diff: "Diff",
  dockerfile: "Dockerfile",
  dotenv: ".env",
  go: "Go",
  graphql: "GraphQL",
  html: "HTML",
  ini: "INI",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  jsonc: "JSONC",
  jsonl: "JSONL",
  jsx: "JSX",
  kotlin: "Kotlin",
  latex: "LaTeX",
  less: "Less",
  lua: "Lua",
  makefile: "Makefile",
  markdown: "Markdown",
  mdx: "MDX",
  nginx: "NGINX",
  php: "PHP",
  powershell: "PowerShell",
  python: "Python",
  r: "R",
  ruby: "Ruby",
  rust: "Rust",
  sass: "Sass",
  scala: "Scala",
  scss: "SCSS",
  sql: "SQL",
  sqlite: "SQLite",
  svelte: "Svelte",
  swift: "Swift",
  toml: "TOML",
  tsx: "TSX",
  typescript: "TypeScript",
  vue: "Vue",
  wasm: "WebAssembly",
  xml: "XML",
  yaml: "YAML",
  zig: "Zig",
};

export const SHIKI_LANGUAGE_ALIASES: Record<string, string> = {
  "c#": "csharp",
  "c++": "cpp",
  batch: "bat",
  cjs: "javascript",
  cmd: "bat",
  docker: "dockerfile",
  env: "dotenv",
  hpp: "cpp",
  hxx: "cpp",
  js: "javascript",
  jsonlines: "jsonl",
  mjs: "javascript",
  md: "markdown",
  plain: "text",
  plaintext: "text",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sqlite: "sql",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  ts: "typescript",
  txt: "text",
  yml: "yaml",
};

const ACRONYM_LABELS = new Set([
  "api",
  "cli",
  "css",
  "csv",
  "dom",
  "html",
  "http",
  "https",
  "ini",
  "json",
  "jsonc",
  "jsonl",
  "jsx",
  "mdx",
  "sql",
  "svg",
  "toml",
  "tsx",
  "xml",
  "yaml",
  "yml",
]);

export function normalizeCodeLanguage(value?: string | null): string | null {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^language-/, "")
    .replace(/^["'`]+|["'`]+$/g, "");
  return normalized || null;
}

export function resolveCodeLanguageId(value?: string | null): string | null {
  const normalized = normalizeCodeLanguage(value);
  return normalized ? SHIKI_LANGUAGE_ALIASES[normalized] ?? normalized : null;
}

export function resolveShikiLanguage(value?: string | null): string {
  const languageId = resolveCodeLanguageId(value);
  return !languageId || TEXT_LANGUAGE_IDS.has(languageId) ? "text" : languageId;
}

export function getCodeLanguageLabel(value?: string | null): string {
  const languageId = resolveCodeLanguageId(value);
  if (!languageId) {
    return "CODE";
  }
  if (TEXT_LANGUAGE_IDS.has(languageId)) {
    return "Plain Text";
  }
  return LANGUAGE_LABEL_BY_ID[languageId] ?? formatUnknownLanguageLabel(languageId);
}

function formatUnknownLanguageLabel(languageId: string): string {
  return languageId
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) =>
      ACRONYM_LABELS.has(part)
        ? part.toUpperCase()
        : `${part.charAt(0).toUpperCase()}${part.slice(1)}`
    )
    .join(" ");
}


/** Unify code and Mermaid header labels with the exact md_ai language table.
 * Streamdown owns its interactive controls and render tree. We only decorate
 * the text of its label, leaving React-owned buttons and diagrams untouched.
 */
export function attachMdAiHeaderLabels(container: HTMLElement): () => void {
  const sync = () => {
    const blocks = container.querySelectorAll<HTMLElement>(
      '[data-streamdown="code-block"], [data-streamdown="mermaid-block"]')
    for (const block of blocks) {
      const mermaid = block.getAttribute("data-streamdown") === "mermaid-block"
      const header = mermaid ? block.firstElementChild :
        block.querySelector('[data-streamdown="code-block-header"]')
      const label = header?.querySelector("span")
      if (!label) continue
      const source = mermaid ? block :
        block.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')
      const languageClass = [...(source?.classList ?? [])].find(cls => cls.startsWith("language-"))
      const language = languageClass?.slice("language-".length)
        ?? label.textContent ?? "text"
      const canonical = getCodeLanguageLabel(resolveCodeLanguageId(language))
      if (label.textContent !== canonical) label.textContent = canonical
      label.classList.add("md-ai-code-language")
    }
  }
  sync()
  // Shiki and Mermaid can hydrate asynchronously and streaming can replace
  // a code fence. The observer is owned by the mounted reply and is disposed.
  const observer = new MutationObserver(records => {
    if (records.every(record => {
      const target = record.target instanceof Element
        ? record.target : record.target.parentElement
      return !!target?.closest('[data-streamdown="code-block-body"], [data-streamdown="mermaid"]')
    })) return
    sync()
  })
  observer.observe(container, { subtree: true, childList: true, characterData: true })
  return () => observer.disconnect()
}
