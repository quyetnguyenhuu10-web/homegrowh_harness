import { useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Icon } from "../icons.shared_leaf.js"
import { useLocale } from "../../i18n/locale.shared_leaf.js";
import type { AppLocale } from "../../i18n/locale.contract.js";
import { getUserBubbleColor, setTodoListVisible, setUserBubbleColor, useTodoListVisible,
  useUserBubbleColor, setThinkingVisible, useThinkingVisible } from "./appearance.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- native Personalization workspace skin
import "./workspace.css"

import { CustomFontSettings } from "./custom_font_settings.js"
import type { PersonalizationFont } from "./custom_fonts.contract.js"
export type { PersonalizationFont } from "./custom_fonts.contract.js"
import { TextAppearanceSettings } from "./text_appearance_settings.js"
import type { TextAppearance } from "./text_appearance.contract.js"

const languages: readonly AppLocale[] = ["vi", "en"]
type SettingsGroup = "general" | "session" | "appearance"
const settingsGroups: readonly SettingsGroup[] = ["general", "session", "appearance"]

/** Bundled vector flags. Regional-indicator emoji show up as VN/GB letters on
 * some Windows installations, so never rely on the system emoji font. */
function LanguageFlag({ locale }: { locale: AppLocale }) {
  if (locale === "vi") return <svg className="hh-personalization__flag"
    data-flag="vi" viewBox="0 0 60 40" xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true" focusable="false">
    <path fill="#DA251D" d="M0 0h60v40H0z"/>
    <path fill="#FFFF00" d="m30 7.5 3 9.2h9.7l-7.9 5.7 3 9.2L30 26l-7.8 5.6 3-9.2-7.9-5.7H27z"/>
  </svg>
  return <svg className="hh-personalization__flag"
    data-flag="en" viewBox="0 0 60 30" xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true" focusable="false">
    <path fill="#012169" d="M0 0h60v30H0z"/>
    <path d="M0 0 60 30M60 0 0 30" stroke="#fff" strokeWidth="6"/>
    <path d="M0 0 60 30M60 0 0 30" stroke="#C8102E" strokeWidth="2"/>
    <path d="M30 0v30M0 15h60" stroke="#fff" strokeWidth="10"/>
    <path d="M30 0v30M0 15h60" stroke="#C8102E" strokeWidth="6"/>
  </svg>
}

export function PersonalizationWorkspace({ onSavePreferences,
  maxRequestRetries = 0, onMaxRequestRetriesChange, onShowThinkingChange,
  initialTab = "general", hostSlots, onTextAppearanceChange, onWebKeywordColorChange,
  customFonts = [], fontsLoading = false, onImportFont, onRemoveFont }: {
  customFonts?: readonly PersonalizationFont[]
  fontsLoading?: boolean
  onImportFont?: (file: File) => Promise<void>
  onRemoveFont?: (id: string) => Promise<void>
  onTextAppearanceChange?: (value: TextAppearance) => void
  onWebKeywordColorChange?: () => void
  maxRequestRetries?: number
  onMaxRequestRetriesChange?: (value: number) => void
  onShowThinkingChange?: (visible: boolean) => void
  /** Select the initial settings panel; later navigation is owned by this component. */
  /** "conversation" remains a compatible entry point for older callers. */
  initialTab?: SettingsGroup | "conversation"
  /** Host-issued physical navigation/content panels, not plugin-created frames. */
  hostSlots?: { navigation: string; main: string }
  onSavePreferences?: (locale: AppLocale, showTodoList: boolean, userBubbleColor: string) => void
} = {}) {
  const { locale, setLocale, t } = useLocale()
  const showTodoList = useTodoListVisible()
  const showThinking = useThinkingVisible()
  const userBubbleColor = useUserBubbleColor()
  const [menuOpen, setMenuOpen] = useState<"language" | null>(null)
  const [activeGroup, setActiveGroup] = useState<SettingsGroup>(
    initialTab === "conversation" ? "appearance" : initialTab)
  const settingsTabId = useId()
  const picker = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    const activePicker = picker.current
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !activePicker?.contains(event.target)) setMenuOpen(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        setMenuOpen(null)
        activePicker?.querySelector("button")?.focus()
      }
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape) }
  }, [menuOpen])
  const openGroup = (group: SettingsGroup) => {
    setActiveGroup(group)
    setMenuOpen(null)
  }
  const navigation = <>
      <div className="hh-personalization__brand">Homegrowth Harness</div>
      <nav className="hh-personalization__nav-sections" aria-label={t("settings.title")} role="tablist"
        aria-orientation="vertical" onKeyDown={event => {
          if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return
          event.preventDefault()
          const index = settingsGroups.indexOf(activeGroup)
          const next = event.key === "Home" ? 0 : event.key === "End" ? settingsGroups.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + settingsGroups.length) % settingsGroups.length
          openGroup(settingsGroups[next]!)
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
        }}>
        {settingsGroups.map(group =>
          <button key={group} type="button" role="tab" id={`${settingsTabId}-${group}`}
            className={activeGroup === group ? "hh-personalization__nav-active" : "hh-personalization__nav-link"}
            aria-selected={activeGroup === group}
            tabIndex={activeGroup === group ? 0 : -1}
            aria-controls={`${settingsTabId}-panel-${group}`}
            onClick={() => openGroup(group)}>
            {t(group === "general" ? "settings.general" : group === "session"
              ? "settings.session" : "settings.appearance")}
          </button>)}
      </nav>
    </>
  const main = <>
      <div className="hh-personalization__inner">
        <header className="hh-personalization__header">
          <h1>{t(activeGroup === "general" ? "settings.general"
            : activeGroup === "session" ? "settings.session" : "settings.appearance")}</h1>
          <p>{t(activeGroup === "general" ? "settings.generalDescription"
            : activeGroup === "session" ? "settings.sessionDescription" : "settings.appearanceDescription")}</p>
        </header>
        {activeGroup === "general" && <section className="hh-personalization__group"
          id={`${settingsTabId}-panel-general`} role="tabpanel"
          aria-labelledby={`${settingsTabId}-general`}>
          <h2 className="hh-personalization__group-title">{t("settings.generalSection")}</h2>
          <div className="hh-personalization__group-card">
        <section className="hh-personalization__card" aria-label={t("personalization.languageTitle")}>
          <div className="hh-personalization__card-copy">
            <h2>{t("personalization.languageTitle")}</h2>
            <p>{t("personalization.languageDescription")}</p>
          </div>
          <div className="hh-personalization__picker hh-personalization__language-picker" ref={picker}>
            <button className="hh-personalization__choice" type="button" onClick={() => setMenuOpen(open => open === "language" ? null : "language")}
              aria-label={t("personalization.languageButton")} aria-haspopup="listbox" aria-expanded={menuOpen === "language"}>
              <LanguageFlag locale={locale}/>
              <span>{t(locale === "vi" ? "personalization.vi" : "personalization.en")}</span>
              <Icon name="down" size={15} className="hh-personalization__chevron"/>
            </button>
            {menuOpen === "language" && <div className="hh-personalization__menu" role="listbox"
              aria-label={t("personalization.languageButton")}>
              {languages.map(language => <button key={language} className="hh-personalization__option"
                type="button" role="option" aria-selected={language === locale}
                onClick={() => { setLocale(language); onSavePreferences?.(language, showTodoList, getUserBubbleColor()); setMenuOpen(null) }}>
                <LanguageFlag locale={language}/>
                <span>{t(language === "vi" ? "personalization.vi" : "personalization.en")}</span>
                {language === locale && <Icon name="check" size={15}/>}
              </button>)}
            </div>}
          </div>
        </section>
          </div>
        </section>}
        {activeGroup === "session" && <section className="hh-personalization__group"
          id={`${settingsTabId}-panel-session`} role="tabpanel"
          aria-labelledby={`${settingsTabId}-session`}>
          <h2 className="hh-personalization__group-title">{t("settings.sessionSection")}</h2>
          <div className="hh-personalization__group-card">
        <section className="hh-personalization__card" aria-label={t("personalization.retryTitle")}>
          <div className="hh-personalization__card-copy">
            <h2>{t("personalization.retryTitle")}</h2>
            <p>{t("personalization.retryDescription")}</p>
          </div>
          <div className="hh-personalization__picker hh-personalization__retry-picker">
            <div className="hh-personalization__stepper" role="group"
              aria-label={t("personalization.retryTitle")}>
              <button type="button" className="hh-personalization__stepper-button"
                aria-label={t("personalization.retryDecrease")}
                disabled={!onMaxRequestRetriesChange || maxRequestRetries <= 0}
                onClick={() => onMaxRequestRetriesChange?.(Math.max(0, maxRequestRetries - 1))}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14"/>
                </svg>
              </button>
              <output className="hh-personalization__stepper-value" aria-live="polite">
                {maxRequestRetries}
              </output>
              <button type="button" className="hh-personalization__stepper-button"
                aria-label={t("personalization.retryIncrease")}
                disabled={!onMaxRequestRetriesChange || maxRequestRetries >= 5}
                onClick={() => onMaxRequestRetriesChange?.(Math.min(5, maxRequestRetries + 1))}>
                <Icon name="plus" size={15}/>
              </button>
            </div>
          </div>
        </section>
          </div>
        </section>}
        {activeGroup === "appearance" && <section className="hh-personalization__group"
          id={`${settingsTabId}-panel-appearance`} role="tabpanel"
          aria-labelledby={`${settingsTabId}-appearance`}>
          <h2 className="hh-personalization__group-title">{t("appearance.textTitle")}</h2>
          <TextAppearanceSettings onChange={onTextAppearanceChange}
            onWebKeywordColorChange={onWebKeywordColorChange} customFonts={customFonts}/>
          <CustomFontSettings fonts={customFonts} loading={fontsLoading} onImport={onImportFont} onRemove={onRemoveFont}/>
          <h2 className="hh-personalization__group-title hh-personalization__subsection-title">
            {t("settings.conversationSection")}
          </h2>
          <div className="hh-personalization__group-card">
        <section className="hh-personalization__card" aria-label={t("personalization.todoTitle")}>
          <div className="hh-personalization__card-copy">
            <h2>{t("personalization.todoTitle")}</h2>
            <p>{t("personalization.todoDescription")}</p>
          </div>
          <label className="hh-personalization__toggle">
            <input type="checkbox" role="switch" aria-label={t("personalization.todoTitle")}
              checked={showTodoList}
              onChange={event => {
                const next = event.currentTarget.checked
                setTodoListVisible(next)
                onSavePreferences?.(locale, next, getUserBubbleColor())
              }}/>
            <span className="hh-personalization__toggle-track" aria-hidden="true"/>
          </label>
        </section>
        <section className="hh-personalization__card" aria-label={t("personalization.thinkingTitle")}>
          <div className="hh-personalization__card-copy">
            <h2>{t("personalization.thinkingTitle")}</h2>
            <p>{t("personalization.thinkingDescription")}</p>
          </div>
          <label className="hh-personalization__toggle">
            <input type="checkbox" role="switch" aria-label={t("personalization.thinkingTitle")}
              checked={showThinking}
              onChange={event => {
                const next = event.currentTarget.checked
                setThinkingVisible(next)
                onShowThinkingChange?.(next)
              }}/>
            <span className="hh-personalization__toggle-track" aria-hidden="true"/>
          </label>
        </section>
        <section className="hh-personalization__card" aria-label={t("personalization.bubbleColorTitle")}>
          <div className="hh-personalization__card-copy">
            <h2>{t("personalization.bubbleColorTitle")}</h2>
            <p>{t("personalization.bubbleColorDescription")}</p>
          </div>
          <label className="hh-personalization__color-choice">
            <input type="color" value={userBubbleColor}
              aria-label={t("personalization.bubbleColorPicker")}
              onChange={event => {
                const next = event.currentTarget.value
                setUserBubbleColor(next)
                onSavePreferences?.(locale, showTodoList, next)
              }}/>
            <span>{userBubbleColor}</span>
          </label>
        </section>
          </div>
        </section>}
      </div>
    </>
  if (hostSlots) {
    const target = (id: string) => {
      const found = typeof document === "undefined" ? null : document.getElementById(id)
      if (!found) throw new Error(`Missing Host Personalization panel: ${id}`)
      return found
    }
    return <>
      {createPortal(navigation, target(hostSlots.navigation))}
      {createPortal(main, target(hostSlots.main))}
    </>
  }
  return <section className="hh-personalization" aria-label={t("settings.title")}>
    <aside className="hh-personalization__navigation" aria-label={t("settings.title")}>
      {navigation}
    </aside>
    <main className="hh-personalization__main">
      {main}
    </main>
  </section>
}
