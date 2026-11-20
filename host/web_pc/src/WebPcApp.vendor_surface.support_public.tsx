import { useEffect, useRef, useState } from "react"
import type { Conversation, VendorConversationAPI, EmbeddedViewContribution, ProtocolError } from "@hh/desktop-protocol/types"
import { createViewContributionOwner } from "./WebPcApp.view_contributions.shared_leaf.js"

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const error = (operation: string, message: string, data: unknown[] = []): ProtocolError =>
  ({ source: "web_host", operation, type: "protocol_error", message, data, causes: [] })

export type WebVendorId = "codex-gateway" | "antigravity"
type WebVendorTransport = {
  base: URL
  openVendorPanel(extensionId: WebVendorId): Promise<URL>
  vendorTabsAsset(name: "vendor-tabs.js" | "vendor-tabs.css"): URL
  vendorConversation<T = unknown>(extensionId: WebVendorId,
    action: "create" | "list" | "query" | "repositories" | "authorize" | "title",
    input?: { repositoryPath?: string; conversationId?: string }): Promise<T>
}
type Registry = { register(entry: EmbeddedViewContribution): void;
  openExternalUrl(extensionId: string, url: string): Promise<void> }

const assets = new Map<string, Promise<void>>()
const loadAsset = (url: string, kind: "script" | "style", once = false): Promise<void> => {
  if (once && assets.has(url)) return assets.get(url)!
  const task = new Promise<void>((resolve, reject) => {
    const element = document.createElement(kind === "script" ? "script" : "link")
    if (element instanceof HTMLScriptElement) element.src = url
    else { element.rel = "stylesheet"; element.href = url }
    element.onload = () => resolve()
    element.onerror = () => { element.remove(); reject(Error("Cannot load vendor asset " + url)) }
    document.head.append(element)
  })
  if (once) {
    assets.set(url, task)
    void task.catch(() => { if (assets.get(url) === task) assets.delete(url) })
  }
  return task
}

type Props = {
  extensionId: WebVendorId
  transport: WebVendorTransport
  conversations: readonly Conversation[]
  onOpenConversation(conversation: Conversation): Promise<void>
  onError(cause: unknown): void
}

/** Executes the two *original, already-built* embedded extension UIs in one
 * Web Host-owned main-content outlet. No right panel, Electron bridge,
 * extension install loop or second ChatContainer is created. */
export function WebVendorSurface({ extensionId, transport,
  conversations, onOpenConversation, onError }: Props) {
  const [failure, setFailure] = useState("")
  const conversationsRef = useRef(conversations)
  const openerRef = useRef(onOpenConversation)
  const reportRef = useRef(onError)
  conversationsRef.current = conversations
  openerRef.current = onOpenConversation
  reportRef.current = onError
  const conversationSubscribers = useRef(new Set<(items: Conversation[]) => void>())
  const repositorySubscribers = useRef(new Set<(items: { path: string; name: string }[]) => void>())
  const titleSubscribers = useRef(new Set<(item: { conversationId: string; title: string }) => void>())
  const selectedId = useRef<string | undefined>(undefined)

  useEffect(() => {
    const filtered = conversations.filter(value => value.chat_vendor?.extension_id === extensionId)
    for (const listener of conversationSubscribers.current) listener(filtered)
    const paths = [...new Set(conversations.map(item => item.repositoryPath))]
    const repos = paths.map(path => ({ path,
      name: path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? path }))
    for (const listener of repositorySubscribers.current) listener(repos)
    const value = conversations.find(item => item.id === selectedId.current)
    if (value) for (const listener of titleSubscribers.current)
      listener({ conversationId: value.id, title: value.title })
  }, [conversations, extensionId])

  useEffect(() => {
    let cancelled = false
    const owner = createViewContributionOwner({
      runtimeId: `hh-web-vendor-${extensionId}`,
      protocol: { error, object, normalizeError: (cause, context): ProtocolError =>
        object(cause) && typeof cause.source === "string" &&
          typeof cause.operation === "string" && typeof cause.type === "string" &&
          typeof cause.message === "string" && Array.isArray(cause.causes) && Array.isArray(cause.data)
          ? cause as ProtocolError
          : { source: context.source, operation: context.operation, type: "exception",
            message: cause instanceof Error ? cause.message : String(cause),
            data: [], causes: [] } },
      conversationScope: () => ({ api: vendorConversations(), dispose() {} }),
    })
    const registryWindow = window as Window & { hostViewRegistry?: Registry }
    const previous = registryWindow.hostViewRegistry
    const vendorConversations = (): VendorConversationAPI => ({
      // Browser-only, opt-in capability: extension selects one conversation
      // in the existing Chat Workspace viewport. No extension panel view,
      // no vendor tab, and no separate React ChatContainer can be allocated.
      web: { async openInPrimaryChat({ conversationId }) {
        const chosen = await transport.vendorConversation<Conversation>(extensionId, "authorize",
          { conversationId })
        if (cancelled || chosen.chat_vendor?.extension_id !== extensionId)
          throw Error("Vendor conversation is not authorized or panel has been disposed")
        selectedId.current = chosen.id
        await openerRef.current(chosen)
      } },
      ui: {
        // The original Astryx pill is rendered by its own UI island inside
        // this outlet. Native guest IPC is intentionally absent on Web.
        mount() { return { update() {}, dispose() {} } },
      },
      create: async input => {
        const created = await transport.vendorConversation<{ conversationId: string }>(
          extensionId, "create", { repositoryPath: input.repositoryPath })
        return created
      },
      list: input => transport.vendorConversation<Conversation[]>(extensionId, "list", input),
      query: input => transport.vendorConversation<Conversation[]>(extensionId, "query",
        input?.repositoryPath ? { repositoryPath: input.repositoryPath } : {}),
      repositories: () => transport.vendorConversation(extensionId, "repositories"),
      async getTitle(input) {
        const local = conversationsRef.current.find(item => item.id === input.conversationId)
        return local?.title ?? await transport.vendorConversation<string>(extensionId, "title", input)
      },
      subscribeConversations(listener) {
        conversationSubscribers.current.add(listener)
        listener(conversationsRef.current.filter(item => item.chat_vendor?.extension_id === extensionId))
        return () => conversationSubscribers.current.delete(listener)
      },
      subscribeRepositories(listener) {
        repositorySubscribers.current.add(listener)
        const paths = [...new Set(conversationsRef.current.map(item => item.repositoryPath))]
        listener(paths.map(path => ({ path,
          name: path.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? path })))
        return () => repositorySubscribers.current.delete(listener)
      },
      subscribeTitles(listener) {
        titleSubscribers.current.add(listener)
        const selected = conversationsRef.current.find(item => item.id === selectedId.current)
        if (selected) listener({ conversationId: selected.id, title: selected.title })
        return () => titleSubscribers.current.delete(listener)
      },
      async open({ conversationId }) {
        throw Error("Web Host does not grant an extension_panel chat target: " + conversationId)
      },
      async close() { /* Web has no extension-owned chat to close. */ },
      setPresentation() { /* Only native Desktop hosts a vendor chat presentation. */ },
    })
    registryWindow.hostViewRegistry = {
      register(entry) {
        // The copied production Host loader verifies document.currentScript,
        // the granted plugin identity, script and mount/dispose lifecycle.
        owner.register(entry)
      },
      async openExternalUrl(source, href) {
        if (cancelled || source !== extensionId) throw Error("Unexpected external OAuth request")
        const url = new URL(href)
        if (url.protocol !== "https:" || url.username || url.password ||
          !(source === "codex-gateway" && url.hostname === "auth.openai.com" &&
            url.pathname === "/oauth/authorize" ||
            source === "antigravity" && url.hostname === "accounts.google.com" &&
            url.pathname === "/o/oauth2/v2/auth"))
          throw Error("Untrusted vendor OAuth URL")
        const tab = window.open(url.href, "_blank", "noopener,noreferrer")
        if (!tab) throw Error("Browser blocked the OAuth tab; copy the link from the account panel")
      },
    }
    const run = async () => {
      await transport.openVendorPanel(extensionId)
      if (cancelled) return
      const tabsCSS = transport.vendorTabsAsset("vendor-tabs.css").href
      const tabsJS = transport.vendorTabsAsset("vendor-tabs.js").href
      await Promise.all([loadAsset(tabsCSS, "style", true), loadAsset(tabsJS, "script", true)])
      if (cancelled) return
      await owner.mount(extensionId,
        new URL(`vendor/${extensionId}/panel.html`, transport.base).href,
        "embedded.js", "embedded.css")
    }
    void run().catch(cause => {
      if (!cancelled) {
        setFailure(cause instanceof Error ? cause.message : String(cause))
        reportRef.current(cause)
      }
    })
    return () => {
      cancelled = true
      owner.clear()
      if (registryWindow.hostViewRegistry !== previous) registryWindow.hostViewRegistry = previous
      conversationSubscribers.current.clear()
      repositorySubscribers.current.clear()
      titleSubscribers.current.clear()
    }
  }, [extensionId, transport])

  return <section className="web-vendor-surface" data-extension-id={extensionId}
    aria-label={extensionId === "antigravity"
      ? "Antigravity" : "OpenAI Codex"}>
    <div id={`hh-web-vendor-${extensionId}`} className="web-vendor-outlet"/>
    {failure && <p className="web-vendor-failure" role="alert">{failure}</p>}
  </section>
}
