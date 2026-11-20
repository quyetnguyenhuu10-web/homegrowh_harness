import type { HHError } from "../error.contract.js"
import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import { isJsonObject } from "./json-object.shared_leaf.js"
import type { MenuOption, MenuApi } from "./menu-api.contract.js";


export type { MenuTarget } from "./menu-api.contract.js";

export type { MenuOption } from "./menu-api.contract.js";

export type { MenuApi } from "./menu-api.contract.js";

const MENU_LIST = new URL("../../../../../../configs/list_menu.toml", import.meta.url)
type NormalizeError = (cause: unknown, context: { source: string; operation: string }) => HHError

function menuError(operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError {
  return {
    source: "cli_menu",
    operation,
    type,
    message,
    data,
    causes,
  }
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw menuError("list_menu", "configuration_error", `${field} must be a non-empty string`, [{ field }])
  }
  return value
}

function menuOption(value: unknown, index: number): MenuOption {
  if (!isJsonObject(value)) {
    throw menuError("list_menu", "configuration_error", `menu[${index}] must be a table`, [{ index }])
  }

  const id = stringField(value.id, `menu[${index}].id`)
  const command = stringField(value.command, `menu[${index}].command`)
  const target = stringField(value.target, `menu[${index}].target`)
  const description = stringField(value.description, `menu[${index}].description`)

  if (target !== "access" && target !== "model" && target !== "cancel") {
    throw menuError("list_menu", "configuration_error", `menu[${index}].target has an invalid value`, [
      { id, target },
    ])
  }
  if (!command.startsWith("/")) {
    throw menuError("list_menu", "configuration_error", `menu[${index}].command must start with /`, [
      { id, command },
    ])
  }

  return { id, command, target, description }
}

async function readMenuList(normalize_error: NormalizeError): Promise<MenuOption[]> {
  let source: string
  try {
    source = await readFile(MENU_LIST, "utf8")
  } catch (error) {
    throw menuError("list_menu", "system_error", "Failed to read menu list", [
      { path: MENU_LIST.pathname },
    ], [normalize_error(error, { source: "cli_menu", operation: "read_menu_list" })])
  }

  let parsed: unknown
  try {
    parsed = parse(source)
  } catch (error) {
    throw menuError("list_menu", "configuration_error", "Failed to parse menu list", [
      { path: MENU_LIST.pathname },
    ], [normalize_error(error, { source: "cli_menu", operation: "parse_menu_list" })])
  }

  if (!isJsonObject(parsed)) {
    throw menuError("list_menu", "configuration_error", "Menu list root must be a TOML table")
  }

  const entries = parsed.menu
  if (!Array.isArray(entries) || entries.length === 0) {
    throw menuError("list_menu", "configuration_error", "menu must contain at least one entry", [
      { path: MENU_LIST.pathname },
    ])
  }

  const options = entries.map(menuOption)
  const ids = new Set<string>()
  const commands = new Set<string>()
  for (const option of options) {
    if (ids.has(option.id)) {
      throw menuError("list_menu", "configuration_error", `menu id is duplicated: ${option.id}`, [{ id: option.id }])
    }
    if (commands.has(option.command)) {
      throw menuError("list_menu", "configuration_error", `menu command is duplicated: ${option.command}`, [
        { command: option.command },
      ])
    }
    ids.add(option.id)
    commands.add(option.command)
  }
  return options
}

/** Error normalization is supplied by the CLI composition root, never
 * imported from another owner's runtime Public API by this parser. */
export function createMenuApi(normalize_error: NormalizeError): MenuApi {
  let errorHandler: ((error: unknown) => void) | null = null

  return {
    async listMenu() {
      try {
        return await readMenuList(normalize_error)
      } catch (error) {
        errorHandler?.(error)
        throw error
      }
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
