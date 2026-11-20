/**
 * Dev-only extraction of Lucide icon nodes from an installed copy.
 * Invocation: node scripts/vendor-lucide.cjs <path-to-lucide-package>
 * Generated SVG path data is self-contained; UI runtime imports no md_ai code.
 * Lucide is licensed under ISC (see original package LICENSE).
 */
const { writeFileSync } = require("node:fs")
const { resolve } = require("node:path")
const pkg = process.argv[2]
if (!pkg) throw Error("Pass an installed lucide package directory")
const lucide = require(resolve(pkg))
const symbols = {
  "columns-4": "Columns4",
  house: "House",
  panel: "PanelLeft",
  "panel-right": "PanelRight",
  plus: "Plus",
  search: "Search",
  settings: "Settings",
  chevron: "ChevronRight",
  down: "ChevronDown",
  arrow: "ArrowUp",
  command: "SquareTerminal",
  folder: "Folder",
  file: "FileText",
  image: "Image",
  globe: "Globe",
  check: "Check",
  copy: "Copy",
  close: "X",
  dots: "Ellipsis",
  brain: "Brain",
  stop: "Square",
  sun: "Sun",
  moon: "Moon",
  "messages-square": "MessagesSquare",
  "square-pen": "SquarePen",
  "folder-open": "FolderOpen",
  compass: "Compass",
  "book-open": "BookOpen",
  "folder-code": "FolderCode",
  "file-plus-2": "FilePlus2",
  diff: "Diff",
  pencil: "Pencil",
  radar: "Radar",
  "list-todo": "ListTodo",
  "square-terminal": "SquareTerminal",
  "layers-3": "Layers3",
  "circle-stop": "CircleStop",
  "scroll-text": "ScrollText",
  keyboard: "Keyboard",
  activity: "Activity",
  maximize: "Maximize",
  "square-x": "SquareX",
  "chevron-up": "ChevronUp",
  "shield-question": "ShieldQuestion",
  "folder-check": "FolderCheck",
  plug: "Plug",
}
const nodes = Object.fromEntries(Object.entries(symbols).map(([id, name]) => {
  if (!Array.isArray(lucide[name])) throw Error("Missing Lucide icon: " + name)
  return [id, lucide[name]]
}))
writeFileSync(resolve(__dirname, "../src/presentation/lucide_icon_nodes.ts"),
  "// Generated from Lucide icon nodes (ISC license). Do not edit by hand.\n" +
  "export const lucideIconNodes = " + JSON.stringify(nodes, null, 2) + " as const\n")
