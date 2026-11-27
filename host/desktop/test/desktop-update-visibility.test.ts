import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { installDesktopUpdateViewOwner } from "../../renderer/src/desktop_update_view.owner.js"

test("Host update icon presents a native window above live chats, without altering their DOM", async () => {
  const dom = new Window()
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of [
    ["window", dom], ["document", dom.document], ["Event", dom.Event],
  ] as const) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  try {
    dom.document.body.innerHTML = `
      <div id="hh-host-shell">
        <main id="hh-host-workspace">
          <div id="hh-host-workspace-frame">
            <button id="hh-host-update-button"></button>
            <section id="hh-host-update-popup" hidden>
              <div class="hh-host-update-card">
                <div class="hh-host-update-title"><span></span>
                  <button id="hh-host-update-close"></button></div>
                <p id="hh-host-update-version"></p>
                <p id="hh-host-update-message"></p>
                <div id="hh-host-update-progress" hidden>
                  <div id="hh-host-update-progress-track">
                    <div id="hh-host-update-progress-fill"></div>
                  </div>
                  <span id="hh-host-update-progress-label"></span>
                </div>
                <details id="hh-host-update-error-details" hidden>
                  <summary id="hh-host-update-error-summary"></summary>
                  <pre id="hh-host-update-error-json"></pre>
                  <button id="hh-host-update-error-copy"></button>
                </details>
                <button id="hh-host-update-action"></button>
              </div>
            </section>
            <div id="chat">Existing conversation remains mounted</div>
          </div>
        </main>
        <aside id="hh-host-panel">Existing extension remains mounted</aside>
      </div>`
    const presentations: { open:boolean; html:string }[] = []
    const owner = installDesktopUpdateViewOwner({
      normalizeError: (_cause, context) => ({
        source: "test", operation: context.operation, type: "state_error",
        message: "unexpected update failure", data: [], causes: [],
      }),
      language: { current: () => "vi", subscribe: () => () => {} },
      invoke: async () => ({ phase: "current", currentVersion: "1.0.0", message: "" }),
      copyDiagnostic: async () => {},
      presentNativeOverlay: async (open, html) => { presentations.push({ open, html }) },
    })
    try {
      const shell = dom.document.getElementById("hh-host-shell")!
      const popup = dom.document.getElementById("hh-host-update-popup")!
      const button = dom.document.getElementById("hh-host-update-button")!
      const close = dom.document.getElementById("hh-host-update-close")!
      expect(popup.parentElement).toBe(shell)
      expect(popup.hidden).toBe(true)
      for (let i = 0; i < 2; i++) {
        button.click()
        expect(presentations.at(-1)?.open).toBe(true)
        expect(presentations.at(-1)?.html).toContain("hh-host-update-action")
        // The hidden DOM is only the authoritative state/controller. The
        // actual popup lives in its own native BrowserWindow above the guest.
        expect(popup.hidden).toBe(true)
        dom.dispatchEvent(new dom.CustomEvent("hh:update-native-action", { detail: "close" }))
        expect(presentations.at(-1)).toEqual({ open:false, html:"" })
        expect(dom.document.getElementById("chat")?.textContent)
          .toBe("Existing conversation remains mounted")
        expect(dom.document.getElementById("hh-host-panel")?.textContent)
          .toBe("Existing extension remains mounted")
      }
      expect(presentations.map(value => value.open)).toEqual([true,false,true,false])
      expect(dom.document.querySelectorAll("img")).toHaveLength(0)
    } finally { owner.dispose() }
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
})
