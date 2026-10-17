/** Pure filename matcher: independent of filesystem traversal and text reading. */
export function createGlobMatcher(pattern: string): (value: string) => boolean {
  const regex = new RegExp(globToRegexSource(normalizeSlashes(pattern)));
  return (value) => regex.test(normalizeSlashes(value));
}

function globToRegexSource(pattern: string): string {
  let output = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const next = pattern[index + 1];
    if (char === "*") {
      if (next === "*") {
        if (pattern[index + 2] === "/") {
          output += "(?:.*/)?";
          index += 2;
        } else {
          output += ".*";
          index += 1;
        }
      } else {
        output += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      output += "[^/]";
      continue;
    }
    if (char === "{") {
      const end = pattern.indexOf("}", index + 1);
      if (end !== -1) {
        const body = pattern.slice(index + 1, end).split(",").map(escapeRegex).join("|");
        output += `(?:${body})`;
        index = end;
        continue;
      }
    }
    output += escapeRegex(char);
  }
  return `${output}$`;
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}
