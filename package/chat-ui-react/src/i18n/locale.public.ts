/** Original public SDK locale entry. All renderer surfaces and the public API
 * must share one authoritative React external store and Host event bridge.
 */
export { getLocale, setLocale, subscribeLocale, translate, useLocale } from "./locale.shared_leaf.js"
export type { AppLocale, TranslationKey } from "./locale.shared_leaf.js"
