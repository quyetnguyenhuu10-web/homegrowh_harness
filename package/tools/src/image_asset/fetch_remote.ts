import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 15_000;

function denied(message: string, data: unknown[] = []): never {
  throw { source: "view_image", operation: "fetch_remote", type: "validation_error",
    message, data, causes: [] };
}

/** Fail closed for all special-use IPv4 ranges and non-IPv4 addresses. */
export function isPublicIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  if (a === undefined || b === undefined || c === undefined) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0 || (b === 0 && c === 2) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function requirePublicHttpsUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); }
  catch { denied("Invalid image URL", [{ url: input }]); }
  if (url.protocol !== "https:" || (url.port && url.port !== "443") ||
      url.username || url.password || !url.hostname || url.hash ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(url.hostname.toLowerCase().replace(/\.$/, ""))) {
    denied("Image URL must be public HTTPS on port 443 without credentials or fragment", [{ url: url.href }]);
  }
  if (isIP(url.hostname) !== 0 && !isPublicIPv4(url.hostname)) {
    denied("Image URL points to a restricted IP", [{ hostname: url.hostname }]);
  }
  if (url.hostname.includes(":") || url.hostname.startsWith("[")) {
    denied("IPv6 image hosts are unsupported", [{ hostname: url.hostname }]);
  }
  return url;
}

async function resolvePublicAddress(hostname: string): Promise<string> {
  if (isPublicIPv4(hostname)) return hostname;
  const entries = await lookup(hostname, { all: true, verbatim: true });
  if (entries.length === 0) denied("Image host has no DNS records", [{ hostname }]);
  // A mixed public/private DNS set is ambiguous and must never be used.
  if (entries.some((entry) => entry.family === 4 && !isPublicIPv4(entry.address))) {
    denied("Image host resolves to a restricted IP", [{ hostname, addresses: entries.map((x) => x.address) }]);
  }
  const address = entries.find((entry) => entry.family === 4 && isPublicIPv4(entry.address));
  if (!address) denied("Image host has no permitted IPv4 address", [{ hostname }]);
  return address.address;
}

interface FetchResult { bytes: Buffer; contentType?: string; redirect?: string }

function requestPinned(url: URL, ip: string, maxBytes: number, signal?: AbortSignal): Promise<FetchResult> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "GET", agent: false, timeout: REQUEST_TIMEOUT_MS,
      // DNS is resolved and checked first. Pin the connection against DNS rebinding.
      lookup: (_host, _options, callback) => callback(null, ip, 4),
      family: 4, headers: { Accept: "image/png,image/jpeg,image/webp", "User-Agent": "HomegrowhHarness-view_image/1" },
    }, (response) => {
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.destroy();
        if (!location) { reject(deniedError("Image redirect is missing Location", [{ status, url: url.href }])); return; }
        resolve({ bytes: Buffer.alloc(0), redirect: location });
        return;
      }
      if (status !== 200) {
        response.destroy();
        reject({ source: "view_image", operation: "fetch_remote", type: "http_error",
          message: "Image request returned HTTP " + status,
          data: [{ status_code: status, url: url.href }], causes: [] });
        return;
      }
      const declared = Number(response.headers["content-length"]);
      if (response.headers["content-length"] !== undefined &&
          (!Number.isSafeInteger(declared) || declared <= 0 || declared > maxBytes)) {
        response.destroy();
        reject(deniedError("Image Content-Length is invalid or exceeds limit", [{ bytes: declared, max_bytes: maxBytes }]));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          response.destroy();
          reject(deniedError("Downloaded image exceeds byte limit", [{ max_bytes: maxBytes }]));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ bytes: Buffer.concat(chunks, total),
        ...(typeof response.headers["content-type"] === "string" ? { contentType: response.headers["content-type"] } : {}) }));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Image HTTPS request timed out")));
    if (signal) {
      if (signal.aborted) req.destroy(new Error("Image request cancelled"));
      else signal.addEventListener("abort", () => req.destroy(new Error("Image request cancelled")), { once: true });
    }
    req.end();
  });
}

function deniedError(message: string, data: unknown[] = []) {
  return { source: "view_image", operation: "fetch_remote", type: "validation_error",
    message, data, causes: [] };
}

/** One HTTPS read per redirect, with per-hop DNS validation and pinned public IPv4. */
export async function fetchRemoteImage(input: string, maxBytes: number, signal?: AbortSignal): Promise<{bytes: Buffer; contentType?: string}> {
  let current = requirePublicHttpsUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const ip = await resolvePublicAddress(current.hostname);
    const response = await requestPinned(current, ip, maxBytes, signal);
    if (!response.redirect) return { bytes: response.bytes,
      ...(response.contentType === undefined ? {} : { contentType: response.contentType }) };
    if (redirects === MAX_REDIRECTS) denied("Image HTTPS redirect limit exceeded");
    current = requirePublicHttpsUrl(new URL(response.redirect, current).href);
  }
  return denied("Image HTTPS redirect limit exceeded");
}
