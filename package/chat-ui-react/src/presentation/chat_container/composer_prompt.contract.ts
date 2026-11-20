/** Declaration-only contract extracted from composer_prompt.ts. Runtime APIs remain in their original owner. */

import type { ChatComposerMcp } from "./types.contract.js";

export type PromptReference = {
  start: number;
  end: number;
  server: ChatComposerMcp;
};

export type ComposerPrompt = {
  text: string;
  references: PromptReference[];
};

export type PromptEdit = {
  prompt: ComposerPrompt;
  caret: number;
};
