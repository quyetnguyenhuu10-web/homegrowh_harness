/** Data-only tool contracts shared by the process adapters, executors and host. */
export interface OpenAIFunctionToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON struct directly: one object or a non-empty array of objects. */
    arguments: Record<string, unknown> | Array<Record<string, unknown>>;
  };
}

export interface OpenAIToolResultMessage {
  role: "tool";
  tool_call_id: string;
  content: string | Array<
    { type: "input_text"; text: string } |
    { type: "input_image"; image_url: string }
  >;
}

export interface OpenAIFunctionToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** Executable path and arguments preceding the final protocol marker. */
export interface ExecutableCommand {
  path: string;
  arguments?: readonly string[];
}
