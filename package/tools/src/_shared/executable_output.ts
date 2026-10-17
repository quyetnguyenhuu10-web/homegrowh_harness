/** Only decodes one native stdout payload; transport and invocation are owned elsewhere. */
export function parseExecutableOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) {
    throw new Error("Executable không trả JSON trên stdout.");
  }
  return JSON.parse(text) as unknown;
}
