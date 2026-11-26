import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { PersonalizationWorkspace } from "@hh/chat-ui-react/personalization"
import { getLocale } from "@hh/chat-ui-react/locale"
import { getTextAppearance, getWebKeywordColor, getThinkingVisible, getTodoListVisible, getUserBubbleColor } from "@hh/chat-ui-react/appearance"
import { applyUiPreferencesSnapshot } from "@hh/chat-ui-react/preferences"
import { createUploadedFontLibrary } from "@hh/chat-ui-react/uploaded-fonts"
import { error } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { ApplicationFrame, useApplicationErrors } from "./application_frame.js"
import { fonts, preferences, request } from "./application_port.js"
function App() {
  const { banner, report } = useApplicationErrors()
  const [library] = useState(() => createUploadedFontLibrary(fonts, undefined, normalize_error, error, "desktop_personalization"))
  const customFonts = useSyncExternalStore(library.subscribe, library.snapshot, library.snapshot)
  const [fontsLoading, setFontsLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [mountRevision, setMountRevision] = useState(0)
  const [retries, setRetries] = useState(0)
  const retryRef = useRef(0), writes = useRef(Promise.resolve()), pending = useRef(0), version = useRef(0)
  const updateRetries = (n: number) => { retryRef.current = n; setRetries(n) }
  const save = (locale = getLocale(), showTodoList = getTodoListVisible(), userBubbleColor = getUserBubbleColor(), maxRequestRetries = retryRef.current, showThinking = getThinkingVisible()) => {
    const snapshot = { locale, showTodoList, userBubbleColor, maxRequestRetries, showThinking, textAppearance: getTextAppearance(), webKeywordColor: getWebKeywordColor() }
    version.current++; pending.current++
    writes.current = writes.current.then(async () => { await request({ method: "set_ui_preferences", preferences: snapshot }) })
      .catch(report).finally(() => { pending.current-- })
  }
  useEffect(() => {
    let live = true
    const refresh = () => {
      const captured = version.current
      void writes.current.then(preferences).then(value => {
        if (live && version.current === captured && pending.current === 0) { applyUiPreferencesSnapshot(value, updateRetries); setReady(true) }
      }).catch(report)
    }
    const stop = window.hhApplication.subscribe(event => {
      if (event.type === "ui_preferences_changed") {
        if (pending.current) return
        version.current++
        if (event.preferences) { applyUiPreferencesSnapshot(event.preferences, updateRetries); setReady(true) }
        else refresh()
      } else if (event.type === "activate" || event.type === "resync") refresh()
      else if (event.type === "deactivate") setMountRevision(value => value + 1)
    })
    refresh()
    void library.restore().catch(report).finally(() => { if (live) setFontsLoading(false) })
    return () => { live = false; stop(); library.dispose() }
  }, [library])
  const remove = async (id: string) => {
    try {
      await writes.current
      await library.remove(id)
      const captured = version.current
      const value = await preferences()
      if (captured === version.current && !pending.current) applyUiPreferencesSnapshot(value, updateRetries)
    } catch (cause) { report(cause); throw cause }
  }
  return <ApplicationFrame banner={banner}>{ready ? <PersonalizationWorkspace key={mountRevision} customFonts={customFonts} fontsLoading={fontsLoading}
    maxRequestRetries={retries} onMaxRequestRetriesChange={n => { updateRetries(n); save() }}
    onSavePreferences={(locale, todo, color) => save(locale, todo, color)}
    onShowThinkingChange={next => save(getLocale(), getTodoListVisible(), getUserBubbleColor(), retryRef.current, next)}
    onTextAppearanceChange={() => save()} onWebKeywordColorChange={() => save()}
    onImportFont={async file => { try { await library.upload(file) } catch (cause) { report(cause); throw cause } }} onRemoveFont={remove}/>
    : <div className="hh-application-loading" role="status" aria-label="Loading preferences"/>}</ApplicationFrame>
}
createRoot(document.getElementById("root")!).render(<App/>)
