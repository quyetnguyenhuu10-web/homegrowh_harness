import { useId, useRef, useState } from "react"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import type { PersonalizationFont } from "./custom_fonts.contract.js"

export function CustomFontSettings({ fonts, loading, onImport, onRemove }: {
  fonts: readonly PersonalizationFont[]; loading?: boolean
  onImport?: (file: File) => Promise<void>; onRemove?: (id: string) => Promise<void>
}) {
  const { t } = useLocale()
  const titleId = useId()
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState("")
  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setFailure("")
    try { await operation() }
    catch (cause) {
      setFailure(cause && typeof cause === "object" && "message" in cause ? String(cause.message) : String(cause))
    } finally { setBusy(false) }
  }
  return <section className="hh-personalization__group hh-personalization__font-library"
    aria-labelledby={titleId}>
    <h2 id={titleId} className="hh-personalization__group-title">{t("appearance.importTitle")}</h2>
    <div className="hh-personalization__group-card">
      <div className="hh-personalization__card">
        <div className="hh-personalization__card-copy"><h2>{t("appearance.importFont")}</h2>
          <p>{t("appearance.importHelp")}</p></div>
        <input ref={fileInput} type="file" hidden accept=".ttf,.otf,.woff,.woff2"
          aria-label={t("appearance.importFont")} disabled={busy || loading || !onImport}
          onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""
            if (file && onImport) void run(() => onImport(file))
          }}/>
        <button type="button" className="hh-personalization__font-import"
          disabled={busy || loading || !onImport} onClick={() => fileInput.current?.click()}>
          {busy ? t("appearance.fontBusy") : t("appearance.importChoose")}
        </button>
      </div>
      {loading ? <p className="hh-personalization__font-empty" role="status">{t("appearance.fontLoading")}</p>
        : fonts.length === 0 ? <p className="hh-personalization__font-empty">{t("appearance.noCustomFonts")}</p>
          : <ul className="hh-personalization__font-list">{fonts.map(font => <li key={font.id}>
            <div><span className="hh-personalization__font-name" title={font.name}>{font.name}</span>
              <span className="hh-personalization__font-meta">{font.format.toUpperCase()} · {Math.ceil(font.size / 1024)} KB</span></div>
            <button type="button" disabled={busy || !onRemove} aria-label={`${t("appearance.removeFont")}: ${font.name}`}
              onClick={() => { if (onRemove) void run(() => onRemove(font.id)) }}>{t("appearance.removeFont")}</button>
          </li>)}</ul>}
      {failure && <p role="alert" className="hh-personalization__font-error">{failure}</p>}
    </div>
  </section>
}
