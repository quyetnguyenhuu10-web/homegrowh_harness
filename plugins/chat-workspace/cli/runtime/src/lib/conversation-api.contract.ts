/** Declaration-only contract extracted from conversation-api.ts. Runtime APIs remain in their original owner. */

export type ConversationAccess = "approval_required" | "full_access" | "read_only" | "none" | "internet_client";

export type ConversationAccessState = ConversationAccess | "pending";

export type ConversationAccessSelection = {
  id: string;
  filesystem_access: "read_only" | "read_write";
  network_access: "none" | "internet_client";
};

export type ConversationRepository = {
  path: string;
  access: ConversationAccessState;
  filesystem_access: "read_only" | "read_write";
  network_access: "none" | "internet_client";
};

export type ConversationValue = {
  conversation_id: string;
  db_path: string;
  db_file: string;
  repository: ConversationRepository | null;
};

export type ConversationApi = {
  currentConversation(): ConversationValue;
  setAccess(access: ConversationAccessSelection): Promise<void>;
  acquireAccessPending(): Promise<{
    repository: ConversationRepository;
    selected_access: ConversationAccess;
    token: string;
  }>;
  completePendingAccess(token: string): Promise<ConversationRepository>;
  setErrorHandler(handler: (error: unknown) => void): void;
};
