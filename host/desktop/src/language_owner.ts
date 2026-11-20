/** Host-owned display language. Plugins own dictionaries, not this preference.
 * A retained panel keeps its language callback while parked. */

import type { HostLanguage, HostLanguageOwner } from "./language_owner.contract.js";
export type { HostLanguage } from "./language_owner.contract.js";
export type { HostLanguageOwner } from "./language_owner.contract.js";
export function createHostLanguageOwner(initial: HostLanguage = "vi"): HostLanguageOwner {
  let language: HostLanguage = initial
  const subscribers = new Set<(value: HostLanguage) => void>()
  return {
    current: () => language,
    set(next: HostLanguage) {
      if (next !== "vi" && next !== "en") throw Error("Unsupported Host language")
      if (language === next) return
      language = next
      for (const listener of [...subscribers]) listener(next)
    },
    subscribe(listener: (value: HostLanguage) => void) {
      subscribers.add(listener)
      listener(language)
      return () => { subscribers.delete(listener) }
    },
  }
}
