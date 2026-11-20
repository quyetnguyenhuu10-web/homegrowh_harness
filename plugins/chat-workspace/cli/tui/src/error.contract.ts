/** Declaration-only contract extracted from error.ts. Runtime APIs remain in their original owner. */

export type TuiError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: TuiError[];
};
