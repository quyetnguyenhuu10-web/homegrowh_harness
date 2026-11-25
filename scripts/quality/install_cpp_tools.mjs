import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const bin = join(root, "build", "lint", ".venv");
const python = join(bin, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
mkdirSync(join(root, "build", "lint"), { recursive: true });
function run(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) {
    console.error(result.error?.message ?? `Command failed: ${executable} (exit ${result.status})`);
    process.exit(result.status || 1);
  }
}
if (!existsSync(python)) run(process.platform === "win32" ? "python" : "python3",
  ["-m", "venv", bin]);
run(python, ["-m", "pip", "install", "--disable-pip-version-check", "--no-input",
  "-r", "scripts/quality/clang-requirements.txt"]);
