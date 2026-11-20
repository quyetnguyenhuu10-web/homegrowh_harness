/** Declaration-only contract extracted from json_failure.ts. Runtime APIs remain in their original owner. */

export type ToolFailure = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: ToolFailure[];
};
