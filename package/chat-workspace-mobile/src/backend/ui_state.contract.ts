/** Declaration-only contract extracted from ui_state.ts. Runtime APIs remain in their original owner. */

import type { SavedTextAppearance } from "../fonts/font_metadata.contract.js";

export type UiPreferences = {
  locale: "vi" | "en";
  showTodoList: boolean;
  /** Omitted in older saved preferences; defaults to visible. */
  showThinking?: boolean;
  userBubbleColor: string;
  /** Empty/unset inherits Tool text color. Old preferences do not need migration. */
  webKeywordColor?: string;
  /** Omission preserves saved overrides; old files remain absent until explicit save. */
  textAppearance?: SavedTextAppearance;
  maxRequestRetries?: number;
};
