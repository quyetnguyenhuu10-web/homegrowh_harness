// Dedicated per-call editor run by the native Account Sandbox, never by the MCP host.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const errors = [];
const successes = [];
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(input?.edits) || input.edits.length === 0)
    throw new Error("edit_file expects a nonempty edits array");
  for (const [i, edit] of input.edits.entries()) {
    if (!edit || typeof edit.path !== "string" || !edit.path ||
        typeof edit.old_content !== "string" || edit.old_content === "" ||
        typeof edit.new_content !== "string") {
      errors.push({ index: i, error: "Invalid edit arguments" });
      continue;
    }
    try {
      const filename = resolve(process.cwd(), edit.path);
      const content = await readFile(filename, "utf8");
      const first = content.indexOf(edit.old_content);
      if (first === -1 || content.indexOf(edit.old_content, first + edit.old_content.length) !== -1)
        throw new Error("old_content must occur exactly once");
      await writeFile(filename,
        content.slice(0, first) + edit.new_content +
        content.slice(first + edit.old_content.length), "utf8");
      successes.push({ index: i, path: filename });
    } catch (error) {
      errors.push({ index: i, path: edit.path, error: String(error?.message ?? error) });
    }
  }
  process.stdout.write(JSON.stringify({ ok: errors.length === 0, results: successes, errors }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, results: successes,
    errors: [...errors, { error: String(error?.message ?? error) }] }));
}
