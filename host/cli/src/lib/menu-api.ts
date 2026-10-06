export type MenuTarget = "access" | "model" | "cancel"

export type MenuOption = {
  id: string
  command: string
  target: MenuTarget
  description: string
}

export type MenuApi = {
  listMenu(): Promise<MenuOption[]>
  setErrorHandler(handler: (error: unknown) => void): void
}

type HHError = {
  source: string
  operation: string
  type: string
  message: string
  data: unknown[]
  causes: HHError[]
}

const MENU_LIST = new URL("../../../../configs/list_menu.toml", import.meta.url)

function menuError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return {
    source: "cli_menu",
    operation,
    type,
    message,
    data,
    causes: [],
  }
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw menuError("list_menu", "configuration_error", `${field} must be a non-empty string`, [{ field }])
  }
  return value
}

function menuOption(value: unknown, index: number): MenuOption {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw menuError("list_menu", "configuration_error", `menu[${index}] must be a table`, [{ index }])
  }

  const item = value as Record<string, unknown>
  const id = stringField(item.id, `menu[${index}].id`)
  const command = stringField(item.command, `menu[${index}].command`)
  const target = stringField(item.target, `menu[${index}].target`)
  const description = stringField(item.description, `menu[${index}].description`)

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

async function readMenuList(): Promise<MenuOption[]> {
  let source: string
  try {
    source = await Bun.file(MENU_LIST).text()
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw menuError("list_menu", "system_error", "Failed to read menu list", [
      { path: MENU_LIST.pathname, error: details },
    ])
  }

  let parsed: unknown
  try {
    parsed = Bun.TOML.parse(source)
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw menuError("list_menu", "configuration_error", "Failed to parse menu list", [
      { path: MENU_LIST.pathname, error: details },
    ])
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw menuError("list_menu", "configuration_error", "Menu list root must be a TOML table")
  }

  const entries = (parsed as Record<string, unknown>).menu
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

export function createMenuApi(): MenuApi {
  let errorHandler: ((error: unknown) => void) | null = null

  return {
    async listMenu() {
      try {
        return await readMenuList()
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
