/** Declaration-only contract extracted from database-chat-caller.public.ts. Runtime APIs remain in their original owner. */

export type DatabaseChatCallerOptions = {
  pageSize?: number;
  maxPages?: number;
  databaseReadLimit?: number;
  onError?: (error: unknown) => void;
  /** Desktop-only presentation correlation; normal TUI rows stay identical. */
  includeToolCallId?: boolean;
};
