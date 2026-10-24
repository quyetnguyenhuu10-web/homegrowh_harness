import definitions from "./tool_groups/standard.json" with { type: "json" };

import type { OpenAIFunctionToolDefinition } from "./_shared/openai_executable_tool.js";

function isToolDefinition(value: unknown): value is OpenAIFunctionToolDefinition {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || !("type" in value) || value.type !== "function"
    || !("function" in value)) return false;
  const fn = value.function;
  return typeof fn === "object" && fn !== null && !Array.isArray(fn)
    && "name" in fn && typeof fn.name === "string"
    && "description" in fn && typeof fn.description === "string"
    && "parameters" in fn && typeof fn.parameters === "object"
    && fn.parameters !== null && !Array.isArray(fn.parameters);
}

const toolDefinitions: OpenAIFunctionToolDefinition[] = definitions.map((item) => {
  if (!isToolDefinition(item)) throw new Error("Invalid configured tool definition");
  return item;
});

export function toolDefinition(name: string): OpenAIFunctionToolDefinition {
  const definition = toolDefinitions.find(
    (item) => item.type === "function" && item.function.name === name,
  );

  if (!definition) {
    throw new Error(`Tool definition not found: ${name}`);
  }

  return structuredClone(definition);
}
