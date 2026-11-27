import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

test("header has one Extension icon, not a separate third-panel control", () => {
  const base = { renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} },
    // Even legacy integrations passing this callback must not show the old icon.
    onRightPanelToggle() {}, rightPanelOpen: true, onExtensionRailToggle() {} }
  for (const open of [false, true]) {
    const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore, ...base, extensionRailOpen: open }))
    expect(html.match(/class="chat-header__right-panel"/g)).toHaveLength(1)
    expect(html).toContain(`aria-label="${open ? "Ẩn" : "Hiện"} thanh icon Extension"`)
    expect(html).toContain(`aria-pressed="${open}"`)
    expect(html).not.toContain("Right Panel")
    expect(html).not.toContain("chat-header__layout-icon--third")
    expect(html).toContain('class="chat-header__layout-icon chat-header__layout-icon--extension"')
  }
})

test("Extension icon fills its panel only when selected", () => {
  const css = read("../../../package/chat-ui-react/src/presentation/chat_container/styles.css")
  expect(css).not.toContain(".chat-header__layout-icon--third::before")
  expect(css).toContain(".chat-header__layout-icon--extension::before")
  expect(css).toContain("left: 62.5%")
  expect(css).toContain("width: 25%")
  expect(css).toContain("background: currentColor")
  expect(css).toContain("color: #bdbdbd")
  expect(css).toMatch(/\.chat-header__layout-icon--extension::before\s*\{[^}]*content:\s*none;/)
  expect(css).toMatch(/\.chat-header__right-panel\[aria-pressed="true"\] \.chat-header__layout-icon--extension::before\s*\{[^}]*content:\s*"";/)
})

test("Host separates hidden rail from hidden extension content", () => {
  const preload = read("../../../host/renderer/src/renderer_bootstrap.public.ts")
  const layout = read("../../../host/renderer/src/host_panel_layout.owner.ts")
  const css = read("../../../host/renderer/src/extension_panel.css")
  const bridge = read("../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx")
  expect(preload).toContain("panel.dataset.railVisible = String(state.rail)")
  expect(preload).toContain('panel.dataset.shellOpen = String(state.panel !== "closed" || state.rail)')
  expect(layout).toContain('const visibleWidth = (panel.dataset.panelPhase === "closed" ? 0 : contentWidth) + railWidth')
  expect(css).toContain('[data-panel-phase="closed"] .extension-content')
  expect(css).toContain('[data-rail-visible="false"] .extension-rail')
  expect(bridge).toContain("rail: extensionRailOpen")
  expect(css).not.toContain("removeChild")
})

test("Desktop starts closed, header toggles rail and closes content on collapse", () => {
  const runtime = read("../../../workspace-frontend/src/ui/runtime.public.tsx")
  const shell = read("../../../host/renderer/src/renderer_bootstrap.public.ts")
  expect(runtime).toContain("useState<{ loading: boolean } | null>(null)")
  expect(runtime).toContain("const [extensionRailOpen, setExtensionRailOpen] = useState(false)")
  expect(shell).toContain('data-panel-phase="closed" data-rail-visible="false" data-shell-open="false"')
  expect(runtime).not.toContain("const togglePanel =")
  expect(runtime).not.toContain("onRightPanelToggle={togglePanel}")
  expect(runtime).toContain('window.dispatchEvent(new Event("hh:extension-collapse"))')
  const onToggle = runtime.slice(runtime.indexOf('const toggleExtensionRail = () =>'), runtime.indexOf('  useEffect(() => {', runtime.indexOf('const toggleExtensionRail = () =>')))
  expect(onToggle.indexOf('window.desktopNative?.setLayoutState({ panel: "closed", rail: false })'))
    .toBeLessThan(onToggle.indexOf('window.dispatchEvent(new Event("hh:extension-collapse"))'))
  expect(runtime).toContain('window.addEventListener("hh:extension-close-panel", hidePanel)')
  expect(runtime).toContain("setExtensionRailOpen(!extensionRailOpen)")
  expect(runtime).toContain("setRightPanel(null)")
})

test("Every extension action toggles close on repeat and switches on another selection", () => {
  const extension = read("../../../host/renderer/src/extension_workspace.owner.ts")
  const runtime = read("../../../workspace-frontend/src/ui/runtime.public.tsx")
  expect(extension).toContain("let desired: string | null = null")
  const click = extension.slice(extension.indexOf('action.addEventListener("click"'), extension.indexOf("actions.append(action)"))
  expect(click).toContain("if (desired === entry.id)")
  expect(click).toContain("desired = null")
  expect(click).toContain("showCatalog(false, true)")
  expect(click).toContain('window.dispatchEvent(new Event("hh:extension-close-panel"))')
  expect(click).toContain("desired = entry.id")
  expect(click).toContain("void activate(entry.id)")
  // Reopening a preserved contribution must reveal it without remounting.
  expect(click).toContain('hh:extension-open-panel')
  const activation = extension.slice(extension.indexOf("const activate = (id: string, strict = false, replacing = false)"))
  expect(activation).toContain("if (revision !== switchRevision || desired !== id) return")
  expect(activation.indexOf("const next = beginLoading(id)"))
    .toBeLessThan(activation.indexOf("await clearing"))
  expect(activation).toContain("await contributions.mount")
  expect(extension).toContain('window.addEventListener("hh:extension-collapse"')
  expect(extension).toContain('window.addEventListener("hh:extension-expand", cancelCollapseCleanup)')
  expect(extension).toContain('cleanupAfterCollapse(closingId)')
  expect(extension).toContain("let catalogChosen = false")
  expect(extension).toContain("catalog.hidden = id !== null || catalogSuppressed")
  expect(extension).toContain("showCatalog(false, true)")
  expect(extension).toContain('catalogButton.dataset.active = "false"')
  expect(extension).toContain("const catalogSelected = id === null && catalogChosen")
  expect(extension).toContain('catalogButton.dataset.active = String(catalogSelected)')
  expect(extension).toContain('item.setAttribute("aria-pressed", String(selected))')
  const catalogClick = extension.slice(extension.indexOf('catalogButton.addEventListener("click"'))
  expect(catalogClick).toContain("const closing = catalogChosen && active === null")
  expect(catalogClick).toContain("showCatalog(!closing, closing)")
  expect(catalogClick).toContain('closing ? "hh:extension-close-panel" : "hh:extension-open-panel"')
  expect(runtime).toContain('window.addEventListener("hh:extension-view-changed", viewChanged)')
})
