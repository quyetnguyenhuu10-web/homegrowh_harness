/** Declaration-only contract extracted from conversation_list.public.ts. Runtime APIs remain in their original owner. */

export type RepoConversations = {
  repo: string;
  conversation_ids: string[];
  first_user_messages: Record<string, string | null>;
};
