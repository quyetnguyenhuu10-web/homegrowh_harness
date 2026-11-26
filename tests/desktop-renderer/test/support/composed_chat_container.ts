/** Production-equivalent composition for renderer tests. The two SDK Public
 * implementations stay independent; their caller provides the Composer port. */
import { createElement } from "react";
import { ChatContainer as UncomposedChatContainer } from "../../../../package/chat-ui-react/src/presentation/chat_container/container.public.js";
import { ChatComposer } from "../../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js";
import type { ChatContainerOptions } from "../../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js";

export function ChatContainer(options: Omit<ChatContainerOptions, "composerComponent">) {
  return createElement(UncomposedChatContainer, { ...options, composerComponent: ChatComposer });
}
