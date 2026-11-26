/** The installed plugin entry is also the native child surface document. */
const surfaceQuery = new URLSearchParams(window.location.search)
if (surfaceQuery.has("hh_chat_surface") || surfaceQuery.get("hh_workspace_frontend") === "1") {
  const styles = document.createElement("link")
  styles.rel = "stylesheet"
  styles.href = new URL("./runtime.public.css", window.location.href).href
  const script = document.createElement("script")
  script.type = "module"
  script.src = new URL("./runtime.public.js", window.location.href).href
  document.head.append(styles, script)
}
