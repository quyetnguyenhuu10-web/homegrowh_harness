import { isChatUIProps, isChatUIAction } from "../../../package/desktop_protocol/src/protocol.public.js"
import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createVendorConversationOwner } from "../../renderer/src/vendor_conversations.owner.js"
import { installNativeChatUI } from "../../../workspace-frontend/src/ui/native_chat_ui.js"
import type { ChatUIProps, ChatUISnapshot, ChatUIEvent } from "@hh/desktop-protocol/types"

const icon = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/><script>alert(1)</script></svg>')
const props: ChatUIProps = { label: "Custom tools", value: "first", expanded: true, x: 10, y: 20,
  brandIcon: icon, items: [{ id: "first", label: "First", icon }, { id: "custom", label: "Custom action", icon }] }
const failure = (operation: string, message: string) => ({source:"desktop", operation, type:"validation_error", message, data:[], causes:[]})

test("chat UI leases are scoped, detached, updated and reject stale actions after remount/dispose", () => {
  const published: { id: string; values: ChatUISnapshot[] }[] = [], actions: unknown[] = []
  const owner = createVendorConversationOwner({ uiProtocol: { isChatUIProps, isChatUIAction }, error: failure,
    async request() { throw Error("UI must never invoke Session/backend") },
    publishUI(id, values) { published.push({id, values}) },
  })
  const scope = owner.scope("custom-extension", undefined, () => { throw Error("UI registration cannot allocate a chat") })
  const input = { id:"tools", placement:"chat.overlay" as const, component:"mode-pill" as const,
    props: structuredClone(props), onAction: (value: unknown) => actions.push(value) }
  const lease = scope.api.ui.mount(input)
  const original = published.at(-1)!.values[0]!
  input.props.label = "mutated"
  expect(original.props.label).toBe("Custom tools")
  expect(() => scope.api.ui.mount(input)).toThrow()
  const event: ChatUIEvent = { id:"tools", instanceId:original.instanceId, intent:{ action:"select", value:"custom" } }
  owner.dispatchUI("foreign", event)
  owner.dispatchUI("custom-extension", {...event, instanceId:"stale"})
  owner.dispatchUI("custom-extension", {...event, intent:{action:"select", value:"not-granted"}})
  expect(actions).toEqual([])
  owner.dispatchUI("custom-extension", event)
  expect(actions).toEqual([{action:"select", value:"custom"}])
  expect(isChatUIAction({action:"close", value:"first"}, props)).toBe(false)
  expect(isChatUIAction({action:"close", value:"custom"}, props)).toBe(false)
  owner.dispatchUI("custom-extension", {...event, intent:{action:"close", value:"custom"}})
  expect(actions).toHaveLength(1)
  lease.update({...props, expanded:false})
  expect(published.at(-1)!.values[0]!.props.expanded).toBe(false)
  expect(() => lease.update({...props, x:NaN})).toThrow()
  lease.dispose(); lease.dispose()
  expect(published.at(-1)!.values).toEqual([])
  owner.dispatchUI("custom-extension", event)
  expect(actions).toHaveLength(1)
  expect(() => lease.update(props)).toThrow()
  const next = scope.api.ui.mount({...input, props})
  expect(published.at(-1)!.values[0]!.instanceId).not.toBe(original.instanceId)
  scope.dispose()
  expect(published.at(-1)!.values).toEqual([])
  next.dispose()
  expect(() => scope.api.ui.mount(input)).toThrow()
})

test("native UI renders arbitrary items, routes clicks/keyboard, updates in place and releases all slots", async () => {
  const win = new Window()
  const saved = { window: globalThis.window, ResizeObserver: globalThis.ResizeObserver, DOMParser: globalThis.DOMParser, Element: globalThis.Element }
  Object.assign(globalThis, { window:win, ResizeObserver:win.ResizeObserver, DOMParser:win.DOMParser, Element:win.Element })
  let receive: (values: ChatUISnapshot[]) => void = () => {}
  const actions: ChatUIEvent[] = [], errors: unknown[] = []
  const snapshot: ChatUISnapshot = {id:"tools", instanceId:"a", component:"mode-pill", placement:"chat.overlay", props}
  let unsubscribed = false
  const stop = installNativeChatUI(listener => { receive=listener; listener([snapshot]); return () => {unsubscribed=true} },
    async event => { actions.push(event) }, cause => errors.push(cause), win.document as unknown as Document)
  try {
    const tabs = win.document.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    expect([...tabs].map(button => button.textContent)).toEqual(["", ""])
    expect([...tabs].map(button => button.getAttribute("aria-label"))).toEqual(["First", "Custom action"])
    expect(win.document.querySelector("script")).toBeNull()
    tabs[1]!.click()
    expect(actions.at(-1)).toEqual({id:"tools", instanceId:"a", intent:{action:"select", value:"custom"}})
    expect(win.document.querySelector('[data-close-chat]')).toBeNull()
    tabs[0]!.dispatchEvent(new win.KeyboardEvent("keydown", {key:"End", bubbles:true}))
    expect(actions.at(-1)!.intent).toEqual({action:"select", value:"custom"})
    const before = tabs[0]
    receive([{...snapshot, props:{...props, value:"custom", expanded:false}}])
    expect(win.document.querySelector('[role="tab"]')).toBe(before)
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true")
    expect(win.document.querySelector<HTMLElement>('[role="tablist"]')!.hidden).toBe(true)
    receive([{...snapshot, props:{...props, value:"chat:dynamic", expanded:true,
      items:[...props.items, {id:"chat:dynamic", label:"Dynamic chat", icon}]}}])
    expect(win.document.querySelectorAll('[data-chat-ui-pill]')).toHaveLength(1)
    expect(win.document.querySelector('[data-tab-value="chat:dynamic"]')).not.toBeNull()
    expect(win.document.querySelector('[data-close-chat]')).toBeNull()
    receive([snapshot])
    expect(win.document.querySelectorAll('[data-chat-ui-pill]')).toHaveLength(1)
    expect(win.document.querySelector('[data-tab-value="chat:dynamic"]')).toBeNull()
    receive([snapshot, {...snapshot, id:"other", instanceId:"b"}])
    expect(win.document.querySelectorAll('[role="tablist"]')).toHaveLength(2)
    receive([])
    expect(win.document.querySelectorAll('[role="tablist"]')).toHaveLength(0)
    expect(win.document.querySelector("style")).toBeNull()
    expect(errors).toEqual([])
  } finally { stop(); Object.assign(globalThis,saved); await win.happyDOM.close() }
  expect(unsubscribed).toBe(true)
})

test("collapsed native pill shows account and real quota while expanded pill retains brand and tabs", async () => {
  const win = new Window()
  const saved = { window: globalThis.window, ResizeObserver: globalThis.ResizeObserver,
    DOMParser: globalThis.DOMParser, Element: globalThis.Element }
  Object.assign(globalThis, { window:win, ResizeObserver:win.ResizeObserver,
    DOMParser:win.DOMParser, Element:win.Element })
  const accountSvg = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg"><path d="M2 2h2v2z"/></svg>')
  const withQuota: ChatUIProps = {...props, expanded:false,
    items:[{id:"accounts", label:"Quản lý tài khoản", icon:accountSvg,
      indicator:{status:"connected", initial:"Q", quota:[
        {label:"5 giờ", remainingPercent:65}, {label:"Tuần", remainingPercent:82}]}},
    {id:"navigation", label:"Điều hướng", icon}]}
  let receive: (values: ChatUISnapshot[]) => void = () => {}
  const actions: ChatUIEvent[] = []
  const snapshot: ChatUISnapshot = {id:"tools", instanceId:"quota", component:"mode-pill",
    placement:"chat.overlay", props:withQuota}
  const stop = installNativeChatUI(listener => {receive=listener; listener([snapshot]); return () => {}},
    async action => {actions.push(action)}, () => {}, win.document as unknown as Document)
  try {
    const brand = win.document.querySelector<HTMLButtonElement>(".hh-native-vendor-brand")!
    const pill = win.document.querySelector<HTMLElement>("[data-chat-ui-pill]")!
    expect(pill.dataset.expanded).toBe("false")
    expect(brand.querySelector(".hh-native-account-avatar")?.textContent).toBe("Q")
    expect(brand.querySelectorAll(".hh-native-account-progress")).toHaveLength(2)
    expect(brand.querySelectorAll("[data-quota-tooltip]")).toHaveLength(2)
    expect(brand.querySelector(".hh-native-account-ring")).not.toBeNull()
    expect(brand.hasAttribute("data-tooltip")).toBe(false)
    expect(win.document.querySelector<HTMLElement>("[role=tablist]")?.hidden).toBe(true)
    brand.dispatchEvent(new win.MouseEvent("click", {bubbles:true, detail:1}))
    expect(actions.at(-1)?.intent).toEqual({action:"toggle"})
    receive([{...snapshot, props:{...withQuota, expanded:true}}])
    expect(brand.querySelector(".hh-native-account-avatar")).toBeNull()
    expect(brand.querySelector("svg")).not.toBeNull()
    expect(win.document.querySelector<HTMLButtonElement>("[data-tab-value=accounts]")
      ?.querySelector(".hh-native-account-avatar")?.textContent).toBe("Q")
    expect(win.document.querySelector<HTMLElement>("[role=tablist]")?.hidden).toBe(false)
    // On Chromium the icon changes after the first click; a second click on
    // the same BRAND button can have detail=1 because its inner target changed.
    brand.dispatchEvent(new win.MouseEvent("click", {bubbles:true, detail:1}))
    expect(actions.at(-1)?.intent).toEqual({action:"account-double-click"})
    expect(actions.filter(action => action.intent.action === "toggle")).toHaveLength(1)
    expect(pill.dataset.expanded).toBe("true")
    receive([snapshot])
    expect(brand.querySelectorAll(".hh-native-account-progress")).toHaveLength(2)
    receive([{...snapshot, props:{...withQuota, items:[{
      ...withQuota.items[0]!, indicator:{status:"loading" as const, initial:"Q"}} ,
      withQuota.items[1]!]}}])
    expect(brand.querySelector(".hh-native-account-dots")).not.toBeNull()
    expect(brand.querySelector(".hh-native-account-ring")).toBeNull()
    expect(win.document.querySelectorAll("[data-chat-ui-pill]")).toHaveLength(1)
  } finally {stop(); Object.assign(globalThis,saved); await win.happyDOM.close()}
})
