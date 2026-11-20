import type { ChatComposerItem, ChatComposerOption } from './types.contract.js';
import type { ChatComposerModelSelection, ModelMenuItem } from "./types.contract.js";
import type { ComposerSelectionOperations } from "./selection_port.contract.js";

/** Caller-composed pure operations. React owns focus/DOM; the caller chooses
 * the selection implementation and its empty-catalog validation policy. */
export interface ComposerSelectionPort extends ComposerSelectionOperations<
  ChatComposerItem, ChatComposerOption, ChatComposerModelSelection, ModelMenuItem
> {
  // Preserve this explicit public composer capability while the independent
  // type-only contract also supplies it to the ChatContainer option.
  searchModels(models: readonly ModelMenuItem[], text: string): ModelMenuItem[]
}
