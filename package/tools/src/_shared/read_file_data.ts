import { createReadStream } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { createInterface } from "node:readline";

export const DEFAULT_READ_LIMIT = 2_000;
export const MAX_LINE_LENGTH = 2_000;
export const MAX_BYTES = 50 * 1_024;
export const SAMPLE_BYTES = 4_096;

export async function readSample(
  path: string,
  size: number,
  sampleSize = SAMPLE_BYTES,
): Promise<Buffer> {
  if (size === 0) return Buffer.alloc(0);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(sampleSize, size));
    const read = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
}

/** Read a bounded segment; the caller owns pagination policy and read-state updates. */
export async function readLines(
  path: string,
  offset: number,
  limit: number,
): Promise<{
  raw: string[];
  count: number;
  cut: boolean;
  more: boolean;
  offset: number;
}> {
  const start = offset - 1;
  const raw: string[] = [];
  let bytes = 0;
  let count = 0;
  let cut = false;
  let more = false;
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });

  for await (const text of lines) {
    count += 1;
    if (count <= start) continue;
    if (raw.length >= limit) {
      more = true;
      continue;
    }
    const line = text.length > MAX_LINE_LENGTH
      ? `${text.slice(0, MAX_LINE_LENGTH)}... (line truncated to ${MAX_LINE_LENGTH} chars)`
      : text;
    const size = Buffer.byteLength(line, "utf8") + (raw.length > 0 ? 1 : 0);
    if (bytes + size <= MAX_BYTES) {
      raw.push(line);
      bytes += size;
      continue;
    }
    cut = true;
    more = true;
    stream.destroy();
    break;
  }
  return { raw, count, cut, more, offset };
}

export async function readDirectoryNames(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return entries
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((left, right) => left.localeCompare(right));
}
