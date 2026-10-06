export type AccessOption = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
  description: string
}

export type AccessApi = {
  listAccess(): Promise<AccessOption[]>
  defaultAccess(): Promise<AccessOption>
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

const ACCESS_LIST = new URL("../../../../configs/list_access.toml", import.meta.url)

function accessError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return {
    source: "cli_access",
    operation,
    type,
    message,
    data,
    causes: [],
  }
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw accessError("list_access", "configuration_error", `${field} must be a non-empty string`, [{ field }])
  }
  return value
}

function accessOption(value: unknown, index: number): AccessOption {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw accessError("list_access", "configuration_error", `access[${index}] must be a table`, [{ index }])
  }

  const item = value as Record<string, unknown>
  const id = stringField(item.id, `access[${index}].id`)
  const filesystem = stringField(item.filesystem_access, `access[${index}].filesystem_access`)
  const network = stringField(item.network_access, `access[${index}].network_access`)
  const description = stringField(item.description, `access[${index}].description`)

  if (filesystem !== "read_only" && filesystem !== "read_write") {
    throw accessError(
      "list_access",
      "configuration_error",
      `access[${index}].filesystem_access has an invalid value`,
      [{ id, filesystem_access: filesystem }],
    )
  }
  if (network !== "none" && network !== "internet_client") {
    throw accessError(
      "list_access",
      "configuration_error",
      `access[${index}].network_access has an invalid value`,
      [{ id, network_access: network }],
    )
  }

  return {
    id,
    filesystem_access: filesystem,
    network_access: network,
    description,
  }
}

async function readAccessList(): Promise<AccessOption[]> {
  let source: string
  try {
    source = await Bun.file(ACCESS_LIST).text()
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw accessError("list_access", "system_error", "Failed to read access list", [
      { path: ACCESS_LIST.pathname, error: details },
    ])
  }

  let parsed: unknown
  try {
    parsed = Bun.TOML.parse(source)
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw accessError("list_access", "configuration_error", "Failed to parse access list", [
      { path: ACCESS_LIST.pathname, error: details },
    ])
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw accessError("list_access", "configuration_error", "Access list root must be a TOML table")
  }

  const entries = (parsed as Record<string, unknown>).access
  if (!Array.isArray(entries) || entries.length === 0) {
    throw accessError("list_access", "configuration_error", "access must contain at least one entry", [
      { path: ACCESS_LIST.pathname },
    ])
  }

  const options = entries.map(accessOption)
  const ids = new Set<string>()
  for (const option of options) {
    if (ids.has(option.id)) {
      throw accessError("list_access", "configuration_error", `access id is duplicated: ${option.id}`, [
        { id: option.id },
      ])
    }
    ids.add(option.id)
  }
  return options
}

async function readDefaultAccess(): Promise<AccessOption> {
  let source: string
  try {
    source = await Bun.file(ACCESS_LIST).text()
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw accessError("default_access", "system_error", "Failed to read access list", [
      { path: ACCESS_LIST.pathname, error: details },
    ])
  }

  let parsed: unknown
  try {
    parsed = Bun.TOML.parse(source)
  } catch (error) {
    const details = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack ?? null }
      : { value: error }
    throw accessError("default_access", "configuration_error", "Failed to parse access list", [
      { path: ACCESS_LIST.pathname, error: details },
    ])
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw accessError("default_access", "configuration_error", "Access list root must be a TOML table")
  }

  const root = parsed as Record<string, unknown>
  const defaultId = stringField(root.default_access, "default_access")
  const options = await readAccessList()
  const selected = options.find((option) => option.id === defaultId)
  if (!selected) {
    throw accessError("default_access", "configuration_error", "default_access does not match any configured access", [
      { default_access: defaultId },
    ])
  }
  return selected
}

export function createAccessApi(): AccessApi {
  let errorHandler: ((error: unknown) => void) | null = null

  return {
    async listAccess() {
      try {
        return await readAccessList()
      } catch (error) {
        errorHandler?.(error)
        throw error
      }
    },
    async defaultAccess() {
      try {
        return await readDefaultAccess()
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
