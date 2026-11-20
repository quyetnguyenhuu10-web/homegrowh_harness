import type { WebfetchFormat } from "./http.contract.js";
export type { WebfetchFormat } from "./http.contract.js";

const MAX_WEBFETCH_BYTES = 5 * 1024 * 1024;

/** One HTTP request with an explicitly owned timeout and abort lifecycle. */
export async function fetchWebfetchBytes(
  url: string,
  format: WebfetchFormat,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<{ response: Response; buffer: ArrayBuffer }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutSeconds * 1000);
  const onAbort = (): void => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143 Safari/537.36",
        Accept:
          format === "html"
            ? "text/html;q=1.0, application/xhtml+xml;q=0.9, */*;q=0.1"
            : format === "text"
              ? "text/plain;q=1.0, text/html;q=0.8, */*;q=0.1"
              : "text/markdown;q=1.0, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText || "request failed"}`);
    }
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_WEBFETCH_BYTES) {
      throw new Error("Response too large (exceeds 5MB limit)");
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_WEBFETCH_BYTES) {
      throw new Error("Response too large (exceeds 5MB limit)");
    }
    return { response, buffer };
  } catch (error) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutSeconds} seconds`, { cause: error });
    }
    if (signal?.aborted) throw new Error("Request aborted", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
