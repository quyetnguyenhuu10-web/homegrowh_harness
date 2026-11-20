/** Declaration-only contract extracted from state.public.ts. Runtime APIs remain in their original owner. */

export type ConversationSelection = Readonly<{
  conversationId: string | null;
  repositoryPath: string | null;
}>;

export type ConversationNavigationState = {
  snapshot(this: void): ConversationSelection;
  subscribe(this: void, listener: () => void): () => void;
  /** Use after a user selection or an acknowledged create-conversation request. */
  open(conversationId: string | null, repositoryPath: string | null): void;
  /** One create request per empty repository until the caller supplies an item.
   * Rejected requests may be retried with clearPendingCreation(). */
  requestMissingConversations(repositories: readonly {
    path: string;
    hasConversations: boolean;
  }[], request: (repositoryPath: string) => void): void;
  clearPendingCreation(repositoryPath: string): void;
};
