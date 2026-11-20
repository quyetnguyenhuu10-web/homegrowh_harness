/** Declaration-only contract extracted from cli-args.ts. Runtime APIs remain in their original owner. */

export type CliArgs = {
  workspace: string;
  conversation: string;
  credentials: Array<{
    signature: string;
    rawApiKey: Buffer;
  }>;
};
