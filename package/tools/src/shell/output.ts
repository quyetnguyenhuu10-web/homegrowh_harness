/** Retain the end of command output, preserving UTF-8 boundaries (md_ai shell semantics). */
export function tailWithMetadata(text: string, maxLines: number, maxBytes: number): { text: string; cut: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, cut: false };
  }
  const out: string[] = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0 && out.length < maxLines; index -= 1) {
    const line = lines[index] ?? "";
    const size = Buffer.byteLength(line, "utf8") + (out.length ? 1 : 0);
    if (bytes + size > maxBytes) {
      if (!out.length) {
        const buf = Buffer.from(line, "utf8");
        let start = Math.max(0, buf.length - maxBytes);
        while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
        out.unshift(buf.subarray(start).toString("utf8"));
      }
      break;
    }
    out.unshift(line);
    bytes += size;
  }
  return { text: out.join("\n"), cut: true };
}
