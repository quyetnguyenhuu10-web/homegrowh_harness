/** Declaration-only contract extracted from tool_error.shared_leaf.ts. Runtime APIs remain in their original owner. */

export interface HHError {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: HHError[];
}
