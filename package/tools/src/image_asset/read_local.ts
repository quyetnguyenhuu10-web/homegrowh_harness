import { open } from "node:fs/promises";
import { resolve } from "node:path";

function invalid(message: string, path: string): never {
  throw { source: "view_image", operation: "read_local", type: "validation_error",
    message, data: [{ path }], causes: [] };
}

/** Read image bytes. Native PSEC already owns filesystem access control. */
export async function readLocalImage(workspacePath: string, requestedPath: string, maxBytes: number): Promise<Buffer> {
  const requested = resolve(workspacePath, requestedPath);
  const handle = await open(requested, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) invalid("Image path is not a regular file", requested);
    if (info.size <= 0 || info.size > maxBytes) invalid("Image exceeds byte limit", requested);
    const pieces: Buffer[] = [];
    let readBytes = 0;
    // Bounded read, even if the source file grows after the initial stat.
    while (readBytes <= maxBytes) {
      const piece = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - readBytes));
      const { bytesRead } = await handle.read(piece, 0, piece.length, null);
      if (bytesRead === 0) break;
      pieces.push(piece.subarray(0, bytesRead));
      readBytes += bytesRead;
    }
    if (readBytes > maxBytes) invalid("Image exceeds byte limit", requested);
    return Buffer.concat(pieces, readBytes);
  } finally {
    await handle.close();
  }
}
