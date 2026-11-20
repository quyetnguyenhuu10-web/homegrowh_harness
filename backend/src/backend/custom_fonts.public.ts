/** Public font API composes the real content-addressed attachment storage.
 * The stateful font owner only receives those two operations, not their module. */
import { assetPath, storeAttachmentBytes } from "./attachment_store.js"
import { createCustomFontsOwner } from "./custom_fonts.js"
import type { CustomFont, CustomFontsPort } from "./custom_fonts.contract.js"
export function createCustomFonts(databaseRoot: string, state: {
  fonts(): CustomFont[]; setFonts(fonts: CustomFont[]): Promise<undefined>
}, normalizeError: Parameters<typeof storeAttachmentBytes>[3]): CustomFontsPort {
  return createCustomFontsOwner(databaseRoot, state, normalizeError, { assetPath, storeAttachmentBytes })
}
export type { CustomFont, CustomFontsPort } from "./custom_fonts.contract.js"
