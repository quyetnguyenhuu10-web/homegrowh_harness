/** Presentation-only inputs. The application translates its authoritative
 * transport and persistence records into these structural view shapes.
 * This module does not define an IPC, Session, or on-disk protocol. */
export type { AttachmentAsset } from "./presentation_contract.contract.js";
export type { ImageAttachment } from "./presentation_contract.contract.js";
export type { McpMention } from "./presentation_contract.contract.js";
export type { QueuedUserMessage } from "./presentation_contract.contract.js";
export type { ConfirmedUserMessage } from "./presentation_contract.contract.js";
export type { FilesystemMode } from "./presentation_contract.contract.js";

/** UI needs only a readable error; the application retains the original
 * structured cause and applies its canonical error normalization at its boundary. */
export type { DisplayError } from "./presentation_contract.contract.js";
export type { FileUndoResult } from "./presentation_contract.contract.js";
export type { FileUndoAttempt } from "./presentation_contract.contract.js";
export type { FileChange } from "./presentation_contract.contract.js";
export type { FileChangesRow } from "./presentation_contract.contract.js";

/** Caller-owned VS Code theme or another icon pack; no icon package dependency. */
export type { ResolveFileIcon } from "./presentation_contract.contract.js";

export { displayErrorMessage } from "./display_error.shared_leaf.js"
