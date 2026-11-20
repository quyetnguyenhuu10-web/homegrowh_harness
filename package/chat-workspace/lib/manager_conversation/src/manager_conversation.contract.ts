/** Declaration-only contract extracted from manager_conversation.public.ts. Runtime APIs remain in their original owner. */

export type ManagedConversation = {
  repo: string;
  conversation_id: string;
  conversation_db_path: string;
  repo_json_path: string;
  terminal_logs_path: string;
  created_repo: boolean;
};
