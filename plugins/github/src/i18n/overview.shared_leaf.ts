import vi from "./vi.json"
import en from "./en.json"

/** @shared-leaf-reason: Boot, repository status and diff views independently
 * publish the same localized Git Overview payload without importing one
 * another's DOM or React owner. This stateless lookup is their common data
 * primitive, not a second locale manager. */
/** @shared-leaf-alternatives: Duplicating the bilingual message mapping in
 * the lightweight boot and heavy React bundles could silently diverge. */
export function overviewMessage(key: keyof typeof vi) {
  return { message: vi[key], localizations: { vi: vi[key], en: en[key] } }
}
