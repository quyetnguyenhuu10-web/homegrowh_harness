// The SDK entry publishes declaration contracts directly. Readable error
// presentation belongs to the ErrorBanner Public API.
export type * from "./chat_container/types.contract.js"
export type { AttachmentAsset, ImageAttachment, McpMention, QueuedUserMessage,
  ConfirmedUserMessage, FileChangesRow, ResolveFileIcon } from "./presentation_contract.contract.js"
export type { CancelRenderPayload, TerminalRenderPayload } from "./tool_renderer.types.js"
export { createCompactionHandle } from "./chat_container/row_handles.public.js";
export type { CompactionHandle } from "./chat_container/compaction_handle.contract.js";
export { createThinkingHandle } from "./chat_container/row_handles.public.js";
export type { ThinkingHandle } from "./chat_container/thinking_handle.contract.js";
export { createToolHandle } from "./chat_container/row_handles.public.js";
export type { ToolHandle } from "./chat_container/tool_handle.contract.js";
export { createErrorBanner, ErrorBanner, displayErrorMessage } from "./error_banner/banner.public.js";
export { menuItems } from "./chat_container/container.public.js";
export { ModelMenu } from "./menu_model/menu.public.js";
export { ChatContainer, createChatContainer, chatContainer } from "./chat_container/container.public.js";
export { ChatConversationHeader } from "./chat_container/header.public.js";
export type { ChatConversationHeaderProps } from "./chat_container/header.public.js";
export { ChatComposer } from "./chat_container/composer.public.js";
export type { ChatComposerProps } from "./chat_container/composer.public.js";
export { LazyChatContainer } from "./chat_container/lazy.public.js";
export { ChatContainerSkeleton, ChatTranscriptSkeleton, ChatComposerSkeleton, ConversationNavigationSkeleton, DesktopSkeleton } from "./chat_container/skeleton.public.js";
export { markdownTokenToHtml, createMarkdownPipeline, stableMarkdownFences,
  markdownRenderBlocks, diffMarkdownBlocks, createMarkdownBlockPipeline } from "./chat_container/markdown.public.js";
export type { StableMarkdownFence } from "./chat_container/markdown.contract.js";
export type { MarkdownBlock, MarkdownBlockChange } from "./chat_container/markdown.contract.js";
export { renderTool, ToolRow } from "./chat_container/container.public.js";
export { sessionPermissionsTool } from "./chat_container/container.public.js";
export type { SessionPermissionsRenderPayload } from "./tool_renderer.types.js";
export type { RenderToolName, RenderToolPayloadMap } from "./chat_container/container.public.js";
export { Icon } from "./icons.public.js";
export { ConversationNavigation } from "./navigation/navigation.public.js";
export { ConversationSplitLayout } from "./navigation/navigation.public.js";
export type { ConversationNavigationItem, NavigationConversation, NavigationRepository, ConversationNavigationProps, ConversationNavigationRequest, ConversationNavigationRequestBuffer } from "./navigation/navigation.contract.js";
export { createConversationNavigationState, bindConversationId } from "./navigation/state.public.js";
export type { ConversationActivityState, ConversationActivityEvent } from "./navigation/activity.public.js";
export type { ConversationNavigationState, ConversationSelection } from "./navigation/state.contract.js";
export { McpPanel } from "./panel_mcp/panel_mcp.public.js";
export type { McpPanelProps, McpPanelRequest, McpPanelRequestBuffer, McpConnectionKind, McpAuthentication, McpProtocolVersion } from "./panel_mcp/panel_mcp.contract.js";

export type { ComposerSelectionPort } from './chat_container/selection_port.js';
