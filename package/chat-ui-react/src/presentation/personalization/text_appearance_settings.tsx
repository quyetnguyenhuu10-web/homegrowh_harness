import type { PersonalizationFont } from "./custom_fonts.contract.js"
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import { createPortal } from "react-dom"
import { Icon } from "../icons.shared_leaf.js"
import type { TranslationKey } from "../../i18n/locale.shared_leaf.js"
import { getTextAppearance, setTextAppearance, useTextAppearance, isTextFontFamily,
  TEXT_APPEARANCE_TARGETS, useWebKeywordColor, setWebKeywordColor } from "./appearance.shared_leaf.js"
import type { TextAppearance, TextAppearanceTarget, TextAppearanceStyle } from "./text_appearance.contract.js"

const builtinFonts = ["Segoe UI", "Arial", "Tahoma", "Verdana", "Calibri", "Roboto", "Inter",
  "Noto Sans", "Georgia", "Times New Roman", "Consolas", "Cascadia Code", "system-ui", "sans-serif", "monospace"]

function fontLabel(filename: string): string {
  return filename.replace(/\.(?:ttf|otf|woff2?)$/i, "")
    .replace(/\[[^\]]*\]$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").trim() || filename
}

/** Editable ARIA combobox. Its list is styled DOM, not a native Windows datalist.
 * Portal prevents the scrolling Appearance panel from clipping the choices. */
export function FontPicker({ id, value, invalid, errorId, customFonts, onChange, onCommit, onCancel }: {
  id: string; value: string; invalid: boolean; errorId?: string
  customFonts: readonly PersonalizationFont[]
  onChange(value: string): void; onCommit(value: string): void; onCancel(): void
}) {
  const { t } = useLocale()
  const menuId = useId()
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(-1)
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden" })
  // Empty storage keeps the existing theme font stack. The picker shows the
  // user's effective default font rather than an empty textbox/placeholder.
  const defaultFontLabel = `Segoe UI (${t("appearance.defaultLabel")})`
  const choices = [{ value: "", label: defaultFontLabel, title: t("appearance.defaultFont"), imported: false },
    ...customFonts.map(font => ({ value: font.family, label: fontLabel(font.name), title: font.name, imported: true })),
    ...builtinFonts.map(name => ({ value: name, label: name, title: name, imported: false }))]
  const selectedImport = choices.find(choice => choice.imported && choice.value === value)
  const internalFamily = /^HHFont_[a-f0-9]{64}$/.test(value)
  const displayValue = selectedImport?.label ?? (internalFamily ? t("appearance.importedFont")
    : value === "" ? defaultFontLabel : value)
  // Keep persisted family IDs stable when a readable display name loses focus.
  const resolveText = (text: string) => {
    if (internalFamily && text === displayValue) return value
    const next = text.trim()
    return choices.find(choice => choice.value === next || choice.label === next || choice.title === next)?.value ?? text
  }
  const search = query.trim().toLocaleLowerCase()
  const filtered = choices.filter(choice => !search
    || choice.label.toLocaleLowerCase().includes(search) || choice.title.toLocaleLowerCase().includes(search)
    || choice.value.toLocaleLowerCase().includes(search))
  const showAll = () => { setQuery(""); setActive(-1); setOpen(true) }
  const choose = (next: string) => {
    onChange(next); onCommit(next); setOpen(false); setQuery(""); setActive(-1)
  }
  useLayoutEffect(() => {
    if (!open || !root.current) return
    const rect = root.current.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - 10
    const above = rect.top - 10
    const upward = below < 220 && above > below
    const width = Math.min(rect.width, window.innerWidth - 16)
    const next: CSSProperties = { position: "fixed", width, left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      maxHeight: Math.max(60, Math.min(280, upward ? above : below)),
      ...(upward ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }) }
    setPosition(current => current.left === next.left && current.width === next.width
      && current.top === next.top && current.bottom === next.bottom && current.maxHeight === next.maxHeight
      && current.position === next.position ? current : next)
  })
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !menu.current?.contains(event.target))
        setOpen(false)
    }
    const scroll = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return
      setOpen(false)
    }
    const resize = () => setOpen(false)
    document.addEventListener("pointerdown", outside)
    window.addEventListener("scroll", scroll, true)
    window.addEventListener("resize", resize)
    return () => {
      document.removeEventListener("pointerdown", outside)
      window.removeEventListener("scroll", scroll, true)
      window.removeEventListener("resize", resize)
    }
  }, [open])
  useEffect(() => {
    if (open && active >= 0) menu.current?.querySelector<HTMLElement>(`[data-font-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [active, open])
  return <div className="hh-personalization__font-combobox" ref={root}>
    <input ref={input} id={id} type="text" role="combobox" value={displayValue} maxLength={160}
      autoComplete="off" spellCheck={false}
      aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      aria-activedescendant={open && active >= 0 && active < filtered.length ? `${menuId}-${active}` : undefined}
      aria-invalid={invalid} aria-describedby={errorId}
      onFocus={showAll} onClick={() => { if (!open) showAll() }}
      onChange={event => { onChange(event.currentTarget.value); setQuery(event.currentTarget.value); setActive(-1); setOpen(true) }}
      onBlur={event => { setOpen(false); onCommit(resolveText(event.currentTarget.value)) }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault(); event.stopPropagation(); onCancel(); setOpen(false); setQuery(""); setActive(-1)
        } else if (event.key === "Enter") {
          event.preventDefault()
          const choice = open && active >= 0 ? filtered[active] : undefined
          if (choice) choose(choice.value)
          else { onCommit(resolveText(event.currentTarget.value)); setOpen(false) }
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault()
          if (!open) { showAll(); setActive(event.key === "ArrowDown" ? 0 : choices.length - 1) }
          else if (filtered.length) setActive(current => current < 0
            ? event.key === "ArrowDown" ? 0 : filtered.length - 1
            : (current + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length)
        } else if (open && (event.key === "Home" || event.key === "End")) {
          event.preventDefault(); setActive(event.key === "Home" ? 0 : filtered.length - 1)
        } else if (event.key === "Tab") setOpen(false)
      }}/>
    <button type="button" className="hh-personalization__font-toggle" tabIndex={-1}
      aria-label={t("appearance.openFonts")} aria-haspopup="listbox" aria-expanded={open}
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        if (open) setOpen(false)
        else { input.current?.focus(); showAll() }
      }}><Icon name="down" size={14}/></button>
    {open && typeof document !== "undefined" && createPortal(<div ref={menu} id={menuId}
      className="hh-personalization__font-menu" style={position} role="listbox"
      aria-label={t("appearance.font")}>
      {filtered.length === 0 ? <div className="hh-personalization__font-no-results">{t("appearance.customFontHint")}</div>
        : filtered.map((choice, index) => <button type="button" role="option" tabIndex={-1}
          id={`${menuId}-${index}`} key={choice.value} data-font-index={index} data-font-value={choice.value}
          className={`hh-personalization__font-option${active === index ? " is-active" : ""}`}
          aria-selected={value.trim() === choice.value}
          title={choice.title} onMouseDown={event => event.preventDefault()}
          onMouseMove={() => setActive(index)} onClick={() => choose(choice.value)}>
          <span className="hh-personalization__font-option-name" style={{ fontFamily: choice.value || undefined }}>{choice.label}</span>
          
          {value.trim() === choice.value && <Icon name="check" size={14}/>}
        </button>)}
    </div>, document.body)}
  </div>
}

const labels: Record<TextAppearanceTarget, TranslationKey> = {
  ai: "appearance.ai", user: "appearance.user", tool: "appearance.tool",
  repository: "appearance.repository", conversation: "appearance.conversation",
}
const defaultColors: Record<TextAppearanceTarget, string> = {
  ai: "#E2E2E2", user: "#E2E2E2", tool: "#929292", repository: "#C1C1C1", conversation: "#DBDBDB",
}

function TextStyleCard({ target, preference, onChange, customFonts }: {
  customFonts: readonly PersonalizationFont[]
  target: TextAppearanceTarget; preference: TextAppearanceStyle; onChange?: (value: TextAppearance) => void
}) {
  const { t } = useLocale()
  const id = useId()
  const [font, setFont] = useState(preference.fontFamily)
  const [invalid, setInvalid] = useState(false)
  useEffect(() => { setFont(preference.fontFamily); setInvalid(false) }, [preference.fontFamily])
  const update = (style: TextAppearanceStyle) => {
    const current = getTextAppearance()
    if (current[target].fontFamily === style.fontFamily && current[target].color === style.color) return
    const next = { ...current, [target]: style }
    setTextAppearance(next)
    onChange?.(getTextAppearance())
  }
  const commitFont = (value: string) => {
    if (!isTextFontFamily(value)) { setInvalid(true); return }
    setInvalid(false)
    setFont(value.trim())
    update({ ...getTextAppearance()[target], fontFamily: value.trim() })
  }
  return <section className="hh-personalization__card hh-personalization__text-card"
    data-text-appearance={target} aria-labelledby={`${id}-title`}>
    <div className="hh-personalization__card-copy">
      <h2 id={`${id}-title`}>{t(labels[target])}</h2>
      <p className="hh-personalization__text-sample" style={{
        fontFamily: preference.fontFamily || undefined,
        color: preference.color || defaultColors[target],
      }}>{t("appearance.preview")}</p>
    </div>
    <div className="hh-personalization__text-controls">
      <div className="hh-personalization__font-choice">
        <label className="hh-personalization__control-label" htmlFor={`${id}-font`}>{t("appearance.font")}</label>
        <FontPicker id={`${id}-font`} value={font} invalid={invalid}
          errorId={invalid ? `${id}-error` : undefined} customFonts={customFonts}
          onChange={next => { setFont(next); setInvalid(false) }} onCommit={commitFont}
          onCancel={() => { setFont(preference.fontFamily); setInvalid(false) }}/>
        {invalid && <span id={`${id}-error`} role="alert">{t("appearance.invalidFont")}</span>}
      </div>
      <label className="hh-personalization__text-color">
        <span className="hh-personalization__control-label">{t("appearance.color")}</span>
        <span className="hh-personalization__color-choice">
          <input type="color" value={preference.color || defaultColors[target]}
            aria-label={`${t("appearance.color")}: ${t(labels[target])}`}
            onChange={event => update({ ...getTextAppearance()[target], color: event.currentTarget.value })}/>
          <span>{preference.color || defaultColors[target]}</span>
        </span>
      </label>
    </div>
  </section>
}

export function TextAppearanceSettings({ onChange, onWebKeywordColorChange, customFonts = [] }: {
  onChange?: (value: TextAppearance) => void
  onWebKeywordColorChange?: () => void
  customFonts?: readonly PersonalizationFont[]
}) {
  const { t } = useLocale()
  const preferences = useTextAppearance()
  const webKeywordColor = useWebKeywordColor()
  const shownColor = webKeywordColor || preferences.tool.color || defaultColors.tool
  return <div className="hh-personalization__group-card">
    {TEXT_APPEARANCE_TARGETS.map(target => <TextStyleCard key={target} target={target}
      preference={preferences[target]} onChange={onChange} customFonts={customFonts}/>)}
    <section className="hh-personalization__card hh-personalization__web-keyword-card"
      data-appearance-web-keyword-color aria-label={t("appearance.webKeywordColor")}>
      <div className="hh-personalization__card-copy">
        <h2>{t("appearance.webKeywordColor")}</h2>
        <p>{t("appearance.webKeywordDescription")}</p>
      </div>
      <label className="hh-personalization__color-choice">
        <input type="color" value={shownColor} aria-label={t("appearance.webKeywordColor")}
          onChange={event => {
            setWebKeywordColor(event.currentTarget.value)
            onWebKeywordColorChange?.()
          }}/>
        <span>{shownColor}</span>
      </label>
    </section>
  </div>
}
