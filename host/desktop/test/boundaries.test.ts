import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve, join } from "node:path"

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sources(join(directory, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(directory, entry.name)] : [])
}
test("Desktop Host never imports any plugin implementation or type, including UI", () => {
  for (const file of sources(resolve(import.meta.dir, "../src"))) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    expect(imports.filter(path => /(?:^|\/)plugins\//.test(path) || /@hh\/(ui|database|session-api)/.test(path))).toEqual([])
  }
})
test("UI Desktop runtime depends on its own presenters and the neutral wire, never Host/Session/DB", () => {
  for (const file of sources(resolve(import.meta.dir, "../../../plugins/ui/src/desktop"))) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    expect(imports.filter(path => /(?:^|\/)(host|plugins\/(database|session-api)|package\/sessions)/.test(path))).toEqual([])
  }
})
