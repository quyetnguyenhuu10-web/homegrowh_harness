import { expect, test } from "bun:test"
import { resolveVscodeIconsTreeIcon } from "../src/explorer/fileIcons/vscodeIcons.js"

test("bundled VSCode Icons resolve file names, extensions and folder states", () => {
  const icon = (name: string, directory = false, open = false) =>
    resolveVscodeIconsTreeIcon(name, directory, open)

  expect(icon("package.json")).toBe(icon("package-lock.json"))
  expect(icon("package.json")).toBe(icon(".npmrc"))
  expect(icon(".gitignore")).not.toBe(icon("package.json"))
  expect(icon("main.ts")).not.toBe(icon("main.cpp"))
  expect(icon("main.tsx")).not.toBe(icon("main.ts"))
  expect(icon("src", true)).not.toBe(icon("src", true, true))
  expect(icon("tests", true)).not.toBe(icon("src", true))
  expect(icon("unknown-extension.qwerty")).toBe(icon("unknown-no-extension"))
  expect(icon("README.md").startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true)
  expect(decodeURIComponent(icon("README.md"))).toContain("<svg xmlns=")
})

test("lib folder uses library artwork with distinct closed and opened states", () => {
  const icon = (name: string, open = false) => resolveVscodeIconsTreeIcon(name, true, open)
  expect(icon("lib")).toBe(icon("library"))
  expect(icon("lib", true)).toBe(icon("library", true))
  expect(icon("lib")).not.toBe(icon("lib", true))
  expect(icon("lib")).not.toBe(icon("unrecognized-folder"))
})

test("Oxlint configuration and ignore files use the bundled Oxc artwork", () => {
  const icon = (name: string) => resolveVscodeIconsTreeIcon(name, false, false)
  const oxlint = icon(".oxlintrc.json")
  expect(icon(".oxlintrc")).toBe(oxlint)
  expect(icon(".oxlintignore")).toBe(oxlint)
  expect(icon("oxlint.config.ts")).toBe(oxlint)
  expect(icon("oxlint.config.mjs")).toBe(oxlint)
  expect(icon("OXLINT.CONFIG.JS")).toBe(oxlint)
  expect(oxlint).not.toBe(icon("config.json"))
  expect(oxlint).not.toBe(icon(".eslintrc.json"))
})
