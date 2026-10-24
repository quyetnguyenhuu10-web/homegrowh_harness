import { mkdir, rename, writeFile, rm } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { dpapi } from "./storage.mjs";
import { DEFAULT_DATA_DIR } from "./config.mjs";

const KEY_FILE = "local_key.dpapi";
export function readLocalKey(directory = DEFAULT_DATA_DIR) {
  const path = join(directory, KEY_FILE);
  if (!existsSync(path)) return null;
  const key = dpapi("unprotect", readFileSync(path, "utf8"));
  if (key.length < 32) throw new Error("Stored ChatGPT local key is invalid");
  return key;
}
export async function writeLocalKey(key, directory = DEFAULT_DATA_DIR) {
  if (typeof key !== "string" || key.length < 32) throw new Error("Invalid ChatGPT local key");
  const path = join(directory, KEY_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = path + "." + randomBytes(8).toString("hex") + ".tmp";
  await writeFile(temp, dpapi("protect", key), { flag: "wx", mode: 0o600 });
  try { await rename(temp, path); }
  catch (error) { await rm(temp, { force: true }); throw error; }
}
