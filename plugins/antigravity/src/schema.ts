// Port of 9Router's cleanJSONSchemaForAntigravity from
// open-sse/translator/formats/gemini.js. The Cloud Code function declaration
// schema is not arbitrary JSON Schema: unsupported keywords reject the request.

type Schema = Record<string, any>

const UNSUPPORTED_SCHEMA_CONSTRAINTS = new Set([
  "minLength", "maxLength", "exclusiveMinimum", "exclusiveMaximum",
  "minItems", "maxItems", "format", "multipleOf",
  "uniqueItems", "contains",
  "unevaluatedProperties", "unevaluatedItems", "contentSchema",
  "prefixItems", "additionalItems",
  "default", "examples",
  "$schema", "$defs", "definitions", "const", "$ref", "$comment",
  "deprecated", "readOnly", "writeOnly",
  "additionalProperties", "propertyNames", "patternProperties", "enumDescriptions",
  "anyOf", "oneOf", "allOf", "not",
  "dependencies", "dependentSchemas", "dependentRequired",
  "title", "optional", "~optional", "if", "then", "else",
  "contentMediaType", "contentEncoding",
  "cornerRadius", "fillColor", "fontFamily", "fontSize", "fontWeight",
  "gap", "padding", "strokeColor", "strokeThickness", "textColor",
  "errorMessage", "errorMessages", "x-errorMessage", "x-errorMessages",
  "markdownDescription", "x-intellij-html-description",
  "x-taplo-info", "x-taplo", "doNotSuggest", "suggestSortText",
  "minProperties", "maxProperties",
])

function removeUnsupportedKeywords(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (Array.isArray(obj)) {
    for (const item of obj) removeUnsupportedKeywords(item)
    return
  }
  for (const key of Object.keys(obj)) {
    if (UNSUPPORTED_SCHEMA_CONSTRAINTS.has(key) || key.startsWith("x-")) {
      delete obj[key]
      continue
    }
    const value = obj[key]
    if (value && typeof value === "object") removeUnsupportedKeywords(value)
  }
}

function convertConstToEnum(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.const !== undefined && !obj.enum) {
    obj.enum = [obj.const]
    delete obj.const
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") convertConstToEnum(value)
  }
}

function convertEnumValuesToStrings(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.enum && Array.isArray(obj.enum)) {
    obj.enum = obj.enum.map((v: unknown) => String(v))
    if (!obj.type) obj.type = "string"
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") convertEnumValuesToStrings(value)
  }
}

function mergeAllOf(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.allOf && Array.isArray(obj.allOf)) {
    const merged: Schema = {}
    for (const item of obj.allOf) {
      if (item.properties) {
        if (!merged.properties) merged.properties = {}
        Object.assign(merged.properties, item.properties)
      }
      if (item.required && Array.isArray(item.required)) {
        if (!merged.required) merged.required = []
        for (const req of item.required) {
          if (!merged.required.includes(req)) merged.required.push(req)
        }
      }
    }
    delete obj.allOf
    if (merged.properties) obj.properties = { ...obj.properties, ...merged.properties }
    if (merged.required) obj.required = [...(obj.required || []), ...merged.required]
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") mergeAllOf(value)
  }
}

function selectBest(items: Schema[]): number {
  let bestIdx = 0
  let bestScore = -1
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const type = item.type
    const score = type === "object" || item.properties ? 3
      : type === "array" || item.items ? 2
      : type && type !== "null" ? 1 : 0
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }
  return bestIdx
}

function flattenAnyOfOneOf(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (Array.isArray(obj.anyOf) && obj.anyOf.length > 0) {
    const nonNullSchemas = obj.anyOf.filter((s: any) => s && s.type !== "null")
    if (nonNullSchemas.length > 0) {
      const selected = nonNullSchemas[selectBest(nonNullSchemas)]
      delete obj.anyOf
      Object.assign(obj, selected)
    }
  }
  if (Array.isArray(obj.oneOf) && obj.oneOf.length > 0) {
    const nonNullSchemas = obj.oneOf.filter((s: any) => s && s.type !== "null")
    if (nonNullSchemas.length > 0) {
      const selected = nonNullSchemas[selectBest(nonNullSchemas)]
      delete obj.oneOf
      Object.assign(obj, selected)
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") flattenAnyOfOneOf(value)
  }
}

function flattenTypeArrays(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.type && Array.isArray(obj.type)) {
    const nonNullTypes = obj.type.filter((t: unknown) => t !== "null")
    if (nonNullTypes.length === 0) obj.type = "string"
    else if (nonNullTypes.length === 1) obj.type = nonNullTypes[0]
    else if (obj.properties && nonNullTypes.includes("object")) obj.type = "object"
    else if (obj.items && typeof obj.items === "object" && Object.keys(obj.items).length > 0
      && obj.items.type && nonNullTypes.includes("array")) obj.type = "array"
    else if (nonNullTypes.includes("string")) obj.type = "string"
    else if (nonNullTypes.includes("number")) obj.type = "number"
    else if (nonNullTypes.includes("integer")) obj.type = "integer"
    else if (nonNullTypes.includes("boolean")) obj.type = "boolean"
    else obj.type = nonNullTypes[0]
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") flattenTypeArrays(value)
  }
}

function ensureObjectType(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.properties && !obj.type) obj.type = "object"
  for (const [key, value] of Object.entries(obj)) {
    if (!value || typeof value !== "object") continue
    if (key === "properties" && !Array.isArray(value)) {
      for (const sub of Object.values(value)) ensureObjectType(sub)
    } else ensureObjectType(value)
  }
}

function convertPrefixItems(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (Array.isArray(obj.prefixItems) && obj.prefixItems.length > 0) {
    const variants = obj.prefixItems.filter((s: any) => s && s.type !== "null")
    if (!obj.items && variants.length === 1) obj.items = variants[0]
    else if (!obj.items && variants.length > 1) obj.items = { anyOf: variants }
    delete obj.prefixItems
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") convertPrefixItems(value)
  }
}

function ensureArrayItems(obj: any): void {
  if (!obj || typeof obj !== "object") return
  if (obj.type === "array") {
    if (!obj.items || typeof obj.items !== "object" || Object.keys(obj.items).length === 0) {
      obj.items = { type: "string" }
    } else if (!obj.items.type) {
      if (obj.items.properties) obj.items.type = "object"
      else if (obj.items.items) obj.items.type = "array"
      else obj.items.type = "string"
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") ensureArrayItems(value)
  }
}

function enforceTypeConstraints(obj: any): void {
  if (!obj || typeof obj !== "object") return
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") enforceTypeConstraints(value)
  }
  if (obj.type === "array") {
    delete obj.properties
    delete obj.required
    if (!obj.items || typeof obj.items !== "object" || Object.keys(obj.items).length === 0) {
      obj.items = { type: "string" }
    } else if (!obj.items.type) {
      if (obj.items.properties) obj.items.type = "object"
      else if (obj.items.items) obj.items.type = "array"
      else obj.items.type = "string"
    }
  } else delete obj.items
  if (obj.type !== "object") {
    delete obj.properties
    delete obj.required
  }
}

/** Return a cloned schema cleaned with 9Router's Antigravity algorithm. */
export function cleanJSONSchemaForAntigravity(schema: any): any {
  if (!schema || typeof schema !== "object") return schema
  const cleaned = structuredClone(schema)

  convertConstToEnum(cleaned)
  convertEnumValuesToStrings(cleaned)
  mergeAllOf(cleaned)
  convertPrefixItems(cleaned)
  flattenAnyOfOneOf(cleaned)
  flattenTypeArrays(cleaned)
  ensureObjectType(cleaned)
  ensureArrayItems(cleaned)
  removeUnsupportedKeywords(cleaned)

  const cleanupRequired = (obj: any): void => {
    if (!obj || typeof obj !== "object") return
    if (obj.required && Array.isArray(obj.required) && obj.properties) {
      const validRequired = obj.required.filter((field: string) =>
        Object.prototype.hasOwnProperty.call(obj.properties, field))
      if (validRequired.length === 0) delete obj.required
      else obj.required = validRequired
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") cleanupRequired(value)
    }
  }
  cleanupRequired(cleaned)

  const addPlaceholders = (obj: any): void => {
    if (!obj || typeof obj !== "object") return
    if (Object.keys(obj).length === 0) {
      obj.type = "object"
      obj.properties = { reason: { type: "string",
        description: "Brief explanation of why you are calling this tool" } }
      obj.required = ["reason"]
      return
    }
    if (obj.type === "object" && (!obj.properties || Object.keys(obj.properties).length === 0)) {
      obj.properties = { reason: { type: "string",
        description: "Brief explanation of why you are calling this tool" } }
      obj.required = ["reason"]
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") addPlaceholders(value)
    }
  }
  addPlaceholders(cleaned)
  enforceTypeConstraints(cleaned)
  return cleaned
}
