import { createPluginLanguage } from "@hh/desktop-protocol/plugin-language"
import vi from "../i18n/vi.json"
import en from "../i18n/en.json"
import { registerOpenFilePanel } from "./embedded.js"

/** Standalone browser entry. Compose the protocol-owned language factory
 * before synchronously registering the lightweight Open File contribution. */
registerOpenFilePanel(createPluginLanguage({ vi, en }))
