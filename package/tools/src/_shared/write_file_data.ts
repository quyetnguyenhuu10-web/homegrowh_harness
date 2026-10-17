import { access, readFile } from "node:fs/promises";

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export async function readFileWithBom(path: string): Promise<{ bom: boolean; text: string }> {
  const buffer = await readFile(path);
  const bom = buffer.length >= 3 &&
    buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  return { bom, text: buffer.subarray(bom ? 3 : 0).toString("utf8") };
}

export function splitBom(text: string): { bom: boolean; text: string } {
  return text.charCodeAt(0) === 0xfeff
    ? { bom: true, text: text.slice(1) }
    : { bom: false, text };
}

export function joinBom(text: string, bom: boolean): string {
  return bom ? `\ufeff${text}` : text;
}

export function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

export function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function convertToLineEnding(text: string, ending: "\n" | "\r\n"): string {
  return ending === "\n" ? text : text.replaceAll("\n", "\r\n");
}
