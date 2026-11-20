/** Declaration-only contract extracted from error.shared_leaf.ts. Runtime APIs remain in their original owner. */

export type HHError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: HHError[];
};

export type Result<T> = {
  value: T;
  error: null;
} | {
  value: null;
  error: HHError;
};
