export type TerminalError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: TerminalError[];
};
