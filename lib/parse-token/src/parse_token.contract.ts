/** Declaration-only contract extracted from parse_token.public.ts. Runtime APIs remain in their original owner. */

export type TokenChannel = "content" | "reasoning";

export type TokenDelta = {
  channel: TokenChannel;
  text: string;
  scope: string;
};

export type ParseTokenError = {
  source: "parse_token";
  operation: "compile_rules" | "parse_delta";
  type: "validation_error" | "protocol_error";
  message: string;
  data: Record<string, unknown>[];
  causes: [];
};
