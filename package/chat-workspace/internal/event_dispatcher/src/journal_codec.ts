/** Stable format codec import path used by existing tools and package tests.
 * Exactly one runtime codec implementation lives in the shared primitive. */
export { encodeJournal, decodeJournal, isPortableJournal } from "./journal_codec.shared_leaf.js"
