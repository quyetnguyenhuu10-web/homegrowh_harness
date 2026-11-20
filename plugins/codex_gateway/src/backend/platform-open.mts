import { spawn } from "node:child_process";

/** Plugin-owned desktop launch. No Electron Host IPC or provider-specific Host policy. */
export async function openSystemResource(resource) {
  if (typeof resource !== "string" || !resource || /[\r\n\0]/.test(resource))
    throw new TypeError("Invalid resource to open");
  const platform = process.platform;
  const command = platform === "win32" ? "explorer.exe" :
    platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [resource], { stdio: "ignore", windowsHide: true });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}
