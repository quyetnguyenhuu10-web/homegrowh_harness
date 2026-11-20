/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import { randomUUID } from "node:crypto"
import { CHAT_THEME } from "./theme.js"
import { tuiError } from "../error.shared_leaf.js"
import { choicesAt, initialSelection, selectOption, selectedItems, validateComposerItems } from "@hh/composer-selection-core"
import { renderChatComposer } from "./composer-view.js"
import type { ChatComposerProps } from "./composer.contract.js"
export type { ChatComposerProps, ChatComposerModelMenuRequest } from "./composer.contract.js"

/** The public composer validates the model catalog and supplies its selection operations. */
export function ChatComposer(options: ChatComposerProps): JSX.Element {
  validateComposerItems(options.composerItems ?? [], { allowEmptyModels: false })
  return renderChatComposer(options, {
    randomUUID, CHAT_THEME, tuiError, choicesAt, initialSelection, selectOption, selectedItems,
  })
}
