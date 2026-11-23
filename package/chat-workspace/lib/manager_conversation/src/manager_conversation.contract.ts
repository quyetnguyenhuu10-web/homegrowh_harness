/** Legacy data shape used by the isolated Chat Workspace migration tests. */

export type ManagedConversation = {
  repo: string;
  conversation_id: string;
  conversation_db_path: string;
  repo_json_path: string;
  terminal_logs_path: string;
  created_repo: boolean;
};
