import Ajv2020 from "ajv/dist/2020.js"
import schemas from "./validation.schemas.json" with { type: "json" }
import { mcpError } from "./error.shared_leaf.js"

// Direct library schema validation, independent of a plugin manifest or Loader.
const ajv = new Ajv2020({ allErrors: true, strict: false })
const localInputs = new Map(Object.entries(schemas).map(([name, schema]) => [name, ajv.compile(schema)]))
export function validateLocal(name: string, input: unknown): void {
  const validate = localInputs.get(name)
  if (!validate || !validate(input)) throw mcpError(name, "Invalid local MCP input", [{
    errors: validate?.errors?.map(error => ({ ...error, params: { ...error.params } })) ?? [],
  }])
}
