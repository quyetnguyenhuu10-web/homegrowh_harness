/** Declaration-only contract extracted from http.ts. Runtime APIs remain in their original owner. */

export interface FetchBytesOptions {
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface FetchedBytes {
  response: Response;
  bytes: Uint8Array;
}
