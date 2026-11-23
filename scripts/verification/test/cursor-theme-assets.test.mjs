import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

const root = resolve(import.meta.dirname, "../../..")
const theme = "Bibata-Modern-Ice-Extra-Large-Windows"
const roles = ["Pointer.cur", "Text.cur", "Busy.ani", "Cross.cur",
  "Alternate.cur", "Dgn1.cur", "Dgn2.cur", "Horz.cur", "Vert.cur",
  "Move.cur", "Unavailable.cur", "Link.cur", "Work.ani", "Help.cur"]

function powershell(command) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", ...command], {
    windowsHide: true, encoding: "utf8", timeout: 30000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout
}

test("both native cursor-copy targets first depend on the asset materializer", () => {
  const cmake = readFileSync(join(root, "CMakeLists.txt"), "utf8")
  const library = readFileSync(join(root, "lib/computer_use_v2/CMakeLists.txt"), "utf8")
  assert.match(cmake, /add_custom_target\(hh_cursor_theme_assets/)
  assert.match(cmake, /scripts\/ensure-cursor-assets\.ps1/)
  assert.match(cmake, /add_dependencies\(homegrowth_harness_cli hh_cursor_theme_assets\)/)
  assert.match(library, /add_dependencies\(computer_use_v2_cursor_test hh_cursor_theme_assets\)/)
})

test("cursor materializer extracts only required assets and is repeatable offline", {
  skip: process.platform !== "win32",
}, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hh-cursor-assets-"))
  try {
    const source = join(temporary, theme)
    const destination = join(temporary, "extracted")
    const archive = join(temporary, "cursor-fixture.zip")
    await mkdir(source, { recursive: true })
    for (const role of roles) await writeFile(join(source, role), `fixture-${role}`)
    // Compress-Archive stores the directory name, matching the official zip.
    const quoted = path => "'" + path.replaceAll("'", "''") + "'"
    powershell(["-Command", `Compress-Archive -LiteralPath ${quoted(source)} -DestinationPath ${quoted(archive)}`])
    const script = join(root, "scripts/ensure-cursor-assets.ps1")
    const args = ["-File", script, "-Destination", destination, "-ArchivePath", archive, "-Offline"]
    powershell(args)
    for (const role of roles) {
      assert.equal(await readFile(join(destination, role), "utf8"), `fixture-${role}`)
    }
    // A complete cached directory requires neither network nor an archive.
    await rm(archive)
    assert.match(powershell(args), /already complete/)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
