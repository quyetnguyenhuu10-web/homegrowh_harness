import type * as Public from "@hh/desktop-protocol/types";
import type { HHError as CanonicalError } from "@hh/error-contract";
import type * as Legacy from "../../src/protocol.public.js";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
export type Unchanged = [
    Assert<Equal<Public.ProtocolError, CanonicalError>>,
    Assert<Equal<Public.ChatRenderItem, Legacy.ChatRenderItem>>,
    Assert<Equal<Public.HostEvent, Legacy.HostEvent>>,
    Assert<Equal<Public.Result<string>, Legacy.Result<string>>>,
    Assert<Equal<Public.AttachmentAsset, Legacy.AttachmentAsset>>,
    Assert<Equal<Public.CustomFont, Legacy.CustomFont>>,
    Assert<Equal<Public.TextAppearance, Legacy.TextAppearance>>,
    Assert<Equal<Public.ImageAttachment, Legacy.ImageAttachment>>,
    Assert<Equal<Public.InterventionInput, Legacy.InterventionInput>>,
    Assert<Equal<Public.QueuedUserMessage, Legacy.QueuedUserMessage>>,
    Assert<Equal<Public.Model, Legacy.Model>>,
    Assert<Equal<Public.ChatInput, Legacy.ChatInput>>,
    Assert<Equal<Public.McpServer, Legacy.McpServer>>,
    Assert<Equal<Public.EmbeddedViewContext, Legacy.EmbeddedViewContext>>,
    Assert<Equal<Public.EmbeddedViewContribution, Legacy.EmbeddedViewContribution>>,
];

const attachment: Public.AttachmentAsset = { id: "fixture", mime: "image/png", size: 12 };
const context: Public.EmbeddedViewContext = { runtimeId: "fixture", slotIds: {}, assetBase: "fixture/" };
// @ts-expect-error Attachment byte count must not become text.
const invalidSize: Public.AttachmentAsset = { id: "fixture", mime: "image/png", size: "12" };
// @ts-expect-error Owner identity is mandatory at the embedded-view boundary.
const missingOwner: Public.EmbeddedViewContext = { slotIds: {}, assetBase: "fixture/" };
const customFont: Public.CustomFont = { id: "a".repeat(64), family: `HHFont_${"a".repeat(64)}`,
    name: "Local.woff2", format: "woff2", size: 1024 };
// @ts-expect-error Only supported local font containers cross the font HTTP boundary.
const invalidFontFormat: Public.CustomFont = { ...customFont, format: "svg" };
// @ts-expect-error Binary byte count cannot be a string.
const invalidFontSize: Public.CustomFont = { ...customFont, size: "1024" };
// @ts-expect-error Filename display metadata is required.
const missingFontName: Public.CustomFont = { id: "id", family: "family", format: "ttf", size: 12 };
export { attachment, context, invalidSize, missingOwner, customFont, invalidFontFormat, invalidFontSize, missingFontName };
