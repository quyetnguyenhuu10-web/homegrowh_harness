import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".toml", ".yaml", ".yml", ".md", ".ps1", ".py", ".cpp", ".h", ".txt", ".env"]);
const SIGNATURES = [
  ["OPENAI_KEY", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{30,}/g],
  ["GITHUB_TOKEN", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g],
  ["GITHUB_FINE_GRAINED", /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g],
  ["AWS_ACCESS_KEY_ID", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["GOOGLE_API_KEY", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["PRIVATE_KEY_BLOCK", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
];

export function checkSecrets(root = DEFAULT_ROOT, paths) {
  const violations = [];
  if (!paths) {
    const files = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root, encoding: "utf8", windowsHide: true,
      // Large working trees can exceed Node's 1 MiB spawnSync output buffer.
      maxBuffer: 32 * 1024 * 1024,
    });
    if (files.status !== 0) {
      return { checked: 0, violations: [{ code: "GIT_FILE_LIST_FAILED", file: ".", line: 0 }] };
    }
    paths = files.stdout.split("\0").filter(Boolean);
  }
  let checked = 0;
  for (const relative of paths) {
    const file = path.resolve(root, relative);
    if (!file.startsWith(path.resolve(root) + path.sep)) continue;
    if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) continue;
    if (/(?:^|[\\/])\.env(?:\.[^\\/]+)?$/.test(relative) && !relative.endsWith(".example")) {
      violations.push({ code: "TRACKED_ENV_FILE", file: relative, line: 1 });
    }
    if (!EXTENSIONS.has(path.extname(file).toLowerCase()) && !path.basename(file).startsWith(".env")) continue;
    const size = fs.statSync(file).size;
    if (size > 2_000_000) continue; // Large non-source artifacts are not suitable for source scanning.
    checked++;
    const text = fs.readFileSync(file, "utf8");
    for (const [code, expression] of SIGNATURES) {
      expression.lastIndex = 0;
      for (const match of text.matchAll(expression)) {
        const line = text.slice(0, match.index).split(/\r?\n/).length;
        // Do not print the matching secret, even on CI.
        violations.push({ code, file: relative.replaceAll("\\", "/"), line });
      }
    }
  }
  return { checked, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, violations } = checkSecrets(process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT);
  for (const v of violations) console.error(`FAIL ${v.code}: ${v.file}:${v.line} [value redacted]`);
  console.log(`secret scan: ${checked} source files, ${violations.length} violation(s)`);
  if (violations.length) process.exitCode = 1;
}
