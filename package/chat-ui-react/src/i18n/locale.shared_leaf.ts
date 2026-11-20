/**
 * @shared-leaf-reason: One renderer-local React external store owns translation
 * snapshots, locale transitions and the exact Host-language event bridge.
 * Unrelated presentation surfaces need this same observable operation; they
 * must not depend on a public feature/composition module to localize text.
 * @shared-leaf-alternatives: Injecting translations through every tool and
 * nested renderer changes exported component APIs and hook lifecycles;
 * cloning stores would split locale, subscribers and Host event ordering.
 */
import { useSyncExternalStore } from "react"
import vi from "./vi.json"
import en from "./en.json"
import type { AppLocale } from "./locale.contract.js";


export type { AppLocale } from "./locale.contract.js";
export type TranslationKey = keyof typeof vi
const dictionaries: Record<AppLocale, Record<TranslationKey, string>> = { vi, en }
const listeners = new Set<() => void>()
const allowed = (value: unknown): value is AppLocale => value === "vi" || value === "en"
function initialLocale(): AppLocale {
  return "vi"
}
let activeLocale: AppLocale = initialLocale()

/** UI preference only: never changes model prompts, logs, or protocol data. */
export function getLocale(): AppLocale { return activeLocale }
export function setLocale(locale: AppLocale) {
  if (!allowed(locale)) throw Error("Unsupported UI locale")
  if (activeLocale === locale) return
  activeLocale = locale
  if (typeof document !== "undefined") document.documentElement.lang = locale
  for (const listener of listeners) listener()
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("hh:language-changed", { detail: { locale } }))
}
export function subscribeLocale(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function translate(key: TranslationKey, params?: Record<string, string | number>): string {
  const pattern = dictionaries[activeLocale][key] ?? vi[key]
  return params ? pattern.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g,
    (placeholder, name: string) => params[name] === undefined ? placeholder : String(params[name])) : pattern
}
export function useLocale() {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale)
  return { locale, setLocale, t: translate }
}
if (typeof document !== "undefined") document.documentElement.lang = activeLocale
if (typeof window !== "undefined") window.addEventListener("hh:host-language", event => {
  const value = (event as CustomEvent<{ locale?: unknown }>).detail?.locale
  if (allowed(value)) setLocale(value)
})
