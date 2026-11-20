import { createPluginLanguage } from "@hh/desktop-protocol/plugin-language"
import vi from "../i18n/vi.json"
import en from "../i18n/en.json"
import { registerGitPanel } from "./embedded.js"

/** This browser Public composition root supplies one canonical locale owner
 * and keeps the independent Git contribution's immediate registration. */
registerGitPanel(createPluginLanguage({ vi, en }))
