/** Declaration-only contract extracted from activity.public.ts. Runtime APIs remain in their original owner. */

export type ConversationActivityEvent = {
  conversationId: string;
  sendId: string;
  status: "running" | "completed" | "failed";
  startedAtMs?: number;
  prompt?: string;
  pauseState?: "pausing" | "paused" | "resuming";
};

export type ActiveConversationSession = {
  sendId: string;
  startedAtMs: number;
  prompt: string;
  pauseState?: "pausing" | "paused" | "resuming";
};

export type ConversationActivityState = {
  revision(this: void): number;
  subscribe(this: void, listener: () => void): () => void;
  observe(this: void, event: ConversationActivityEvent): void;
  /** A local spinner hint, never proof of a running Session. Host activity
   * takes ownership; the returned rollback only removes this intent. */
  beginPending(this: void, conversationId: string, sendId: string): () => void;
  isBusy(this: void, conversationId: string): boolean;
  isRunning(this: void, conversationId: string): boolean;
  running(this: void, conversationId: string): ActiveConversationSession | null;
  forget(this: void, conversationId: string): void;
};
