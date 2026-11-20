/** Declaration-only contract extracted from session_current.ts. Runtime APIs remain in their original owner. */

export type OpenAIUserMessage = {
  role: "user";
  content: string;
};

export type SessionCurrent = {
  messages: [OpenAIUserMessage];
};
