/** UI contract corresponding to plugins/tui/src/chat_container/types.ts. */

export type { AttachmentAsset, ImageAttachment, McpMention, QueuedUserMessage, ConfirmedUserMessage, FileChangesRow, ResolveFileIcon } from "../presentation_contract.contract.js";
export type { CancelRenderPayload, TerminalRenderPayload } from "../tool_renderer.types.js";
/** Data supplied by the application recovery owner; no storage or Send policy. */
/** Data supplied by the application recovery owner; no storage or Send policy. */
export type { RecoverableSend } from "./types.contract.js";
export type { FolderExplorerEntry } from "./types.contract.js";
export type { ChatContextUsage } from "./types.contract.js";
export type { Subscription } from "./types.contract.js";
export type { Observable } from "./types.contract.js";
export type { ChatActivityBuffer } from "./types.contract.js";
export type { MutableChatActivityBuffer } from "./types.contract.js";
export type { ChatContextUsageBuffer } from "./types.contract.js";
export type { MutableChatContextUsageBuffer } from "./types.contract.js";

/** Optional browser terminal input path; PTY ownership remains with the caller. */
export type { TerminalRequestBuffer } from "./types.contract.js";

/** UI-only tool lifecycle, independent of the Session/Host payload contract. */
export type { ToolLifecycle } from "./types.contract.js";

export type { BannerStatus } from "./types.contract.js";
export type { BannerNotice } from "./types.contract.js";
export type { PersistenceWarning } from "./types.contract.js";
export type { ErrorBannerApi } from "./types.contract.js";
export type { ChatErrorBannerRenderItem } from "./types.contract.js";

export type { ChatRenderItem } from "./types.contract.js";
export type { WorkspaceAccessApprovalView } from "./types.contract.js";
export type { ExtensionDeployApprovalView } from "./types.contract.js";
export type { TerminalUnsandboxedApprovalView } from "./types.contract.js";
export type { ChatPageDirection } from "./types.contract.js";
export type { ChatPageRequest } from "./types.contract.js";
export type { ChatPageResponse } from "./types.contract.js";
export type { ChatRequestBuffer } from "./types.contract.js";
export type { ChatRenderBufferMutation } from "./types.contract.js";
export type { ChatRenderBufferChange } from "./types.contract.js";
export type { ChatRenderBuffer } from "./types.contract.js";
export type { MutableChatRenderBuffer } from "./types.contract.js";
export type { ChatInput } from "./types.contract.js";
export type { ChatInputBuffer } from "./types.contract.js";
/** Presentation only. Queue ownership, ordering and native submission stay in the caller. */
export type { ChatQueuedDrafts } from "./types.contract.js";
export type { ChatComposerOption } from "./types.contract.js";
export type { ChatComposerSelectItem } from "./types.contract.js";
export type { ChatComposerModelItem } from "./types.contract.js";
export type { ChatComposerContextWindowItem } from "./types.contract.js";
export type { ChatComposerItem } from "./types.contract.js";
/** The + menu has no implicit entries or built-in actions. */
export type { ChatComposerAddItem } from "./types.contract.js";
export type { ChatComposerModelSelection } from "./types.contract.js";
export type { ChatComposerMcp } from "./types.contract.js";
export type { ModelMenuItem } from "./types.contract.js";
export type { ChatContainerMenuData } from "./types.contract.js";
export type { ChatContainerOptions } from "./types.contract.js";
