import { ConversationNavigationSkeleton } from "../chat_container/skeleton.shared_leaf.js"
import { HomeRail } from "./home_rail.js"
import { installConversationSplitter } from "./navigation_splitter.js"
import { ConversationNavigationToggle } from "./navigation_toggle.js"
import { NavigationVisibilityContext } from "./navigation_visibility.shared_leaf.js"
import "./split_layout.css"
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Icon, PersonalizationIcon } from "../icons.shared_leaf.js"
import { useLocale } from "../../i18n/locale.shared_leaf.js"


import { revealSelectedConversation, installSelectedConversationSticky } from "./visibility.js"
import { useTextAppearance } from "../personalization/appearance.shared_leaf.js"
import { ConversationTitle } from "./conversation_title.js"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./LeftPanel.css"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./LeftPanelConversationMenu.css"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./styles.css"
import type { NavigationConversation, NavigationRepository, ConversationNavigationProps } from "./navigation.contract.js";


/** One caller-defined entry: navigation never discovers or joins conversations. */
export type { NavigationConversation } from "./navigation.contract.js";
export type { NavigationRepository } from "./navigation.contract.js";
export type { ConversationNavigationItem } from "./navigation.contract.js";
export type { ConversationNavigationRequest } from "./navigation.contract.js";
export type { ConversationNavigationRequestBuffer } from "./navigation.contract.js";
export type { ConversationNavigationProps } from "./navigation.contract.js";
export { HomeRail };

const PREVIEW_LIMIT = 5 // D:/md_ai/src/renderer/shell/navigation/LeftPanel.ts
// Exact nine-cell progression from the supplied BlocksWave SVG. Each mounted
// conversation owns its animation identifiers so concurrent sessions cannot
// accidentally synchronize another conversation's icon.
const BLOCK_WAVE_CELLS = [
  { x: 1, y: 1, delay: 0 },
  { x: 8.33, y: 1, delay: 0.1 },
  { x: 1, y: 8.33, delay: 0.1 },
  { x: 15.66, y: 1, delay: 0.2 },
  { x: 8.33, y: 8.33, delay: 0.2 },
  { x: 1, y: 15.66, delay: 0.2 },
  { x: 15.66, y: 8.33, delay: 0.3 },
  { x: 8.33, y: 15.66, delay: 0.3 },
  { x: 15.66, y: 15.66, delay: 0.4 },
] as const

function ConversationActivityIcon() {
  const uniqueId = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const firstId = `hh-block-wave-start-${uniqueId}`
  const lastId = `hh-block-wave-end-${uniqueId}`
  return <svg className="left-panel__activity-spinner" viewBox="0 0 24 24"
    role="status" aria-label="Đang hoạt động" focusable="false" fill="currentColor">
    {BLOCK_WAVE_CELLS.map(({ x, y, delay }, index) => {
      const begin = index === 0 ? `0;${lastId}.end+0.2s` : `${firstId}.begin+${delay}s`
      const xValues = `${x};${x + 3};${x}`
      const yValues = `${y};${y + 3};${y}`
      return <rect key={index} x={x} y={y} width="7.33" height="7.33">
        <animate id={index === 0 ? firstId : index === 8 ? lastId : undefined}
          attributeName="x" begin={begin} dur="0.6s" values={xValues}/>
        <animate attributeName="y" begin={begin} dur="0.6s" values={yValues}/>
        <animate attributeName="width" begin={begin} dur="0.6s" values="7.33;1.33;7.33"/>
        <animate attributeName="height" begin={begin} dur="0.6s" values="7.33;1.33;7.33"/>
      </rect>
    })}
  </svg>
}

const key = (path: string) => path.replace(/\\/g, "/").toLowerCase().replace(/\/$/, "")
const isSamePath = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && key(a) === key(b)

// A native Electron WebContentsView can cover Host DOM immediately to the
// right of navigation. Keep the entire portaled menu INSIDE the navigation
// panel instead of opening under the native chat surface.
const actionMenuPosition = (button: HTMLButtonElement) => {
  const rect = button.getBoundingClientRect()
  const panel = button.closest(".left-panel")?.getBoundingClientRect()
  const height = 200, margin = 8, gap = 6
  const navLeft = Math.max(margin, panel ? panel.left + margin : margin)
  const navRight = Math.min(window.innerWidth - margin,
    panel ? panel.right - margin : window.innerWidth - margin)
  const width = Math.min(310, Math.max(0, navRight - navLeft))
  const above = rect.top - height - gap
  const below = rect.bottom + gap
  return {
    top: Math.round(Math.max(margin, Math.min(window.innerHeight - height - margin,
      above >= margin ? above : below))),
    left: Math.round(Math.max(navLeft, Math.min(navRight - width, rect.right - width))),
    width: Math.round(width),
  }
}

export function ConversationNavigation({
  items, state, requestBuffer, activity, brandLogoSrc, onOpenMcp, onOpenPersonalization, embedded = false,
  initiallyCollapsedRepositories = [], onCollapsedRepositoriesChange, canOpenInSidebar = false,
}: ConversationNavigationProps) {
  const { t } = useLocale()
  const textAppearance = useTextAppearance()
  useSyncExternalStore(activity?.subscribe ?? (() => () => {}), activity?.revision ?? (() => 0), () => 0)
  const running = (conversation: NavigationConversation) => activity?.isBusy(conversation.id) ?? conversation.running
  const selection = useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot)
  const activeConversationId = selection.conversationId
  const activeRepositoryPath = selection.repositoryPath
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false)
  const [conversationActionsOpen, setConversationActionsOpen] = useState<string | null>(null)
  const [conversationActionsPosition, setConversationActionsPosition] = useState({ top: 0, left: 0, width: 310 })
  const conversationActionsAnchor = useRef<HTMLButtonElement | null>(null)
  const [renameTarget, setRenameTarget] = useState<NavigationConversation | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameError, setRenameError] = useState("")
  const renameDialog = useRef<HTMLDialogElement>(null)
  const [deletingConversationId, setDeletingConversationId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<{ conversationId: string; message: string } | null>(null)
  const [copyPathError, setCopyPathError] = useState<{ conversationId: string; message: string } | null>(null)
  const [copyingPathId, setCopyingPathId] = useState<string | null>(null)
  useEffect(() => {
    if (renameTarget) renameDialog.current?.showModal()
    else renameDialog.current?.close()
  }, [renameTarget])
  useEffect(() => {
    if (!conversationActionsOpen) return
    const updatePosition = () => {
      const anchor = conversationActionsAnchor.current
      if (!anchor) return
      setConversationActionsPosition(actionMenuPosition(anchor))
    }
    const dismissOnOutsideClick = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (conversationActionsAnchor.current?.contains(target)) return
      if (target instanceof Element && target.closest(".left-panel__conversation-actions-menu")) return
      conversationActionsAnchor.current = null
      setConversationActionsOpen(null)
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      conversationActionsAnchor.current?.focus()
      conversationActionsAnchor.current = null
      setConversationActionsOpen(null)
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("scroll", updatePosition, true)
    document.addEventListener("pointerdown", dismissOnOutsideClick)
    document.addEventListener("keydown", dismissOnEscape)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("scroll", updatePosition, true)
      document.removeEventListener("pointerdown", dismissOnOutsideClick)
      document.removeEventListener("keydown", dismissOnEscape)
    }
  }, [conversationActionsOpen])
  const [search, setSearch] = useState("")
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [collapsedRepositories, setCollapsedRepositories] = useState<ReadonlySet<string>>(
    () => new Set(initiallyCollapsedRepositories.map(key)))
  const navigationRef = useRef<HTMLDivElement>(null)
  const [stickyEdge, setStickyEdge] = useState<"top" | "bottom" | null>(null)
  const plainConversations = items.filter((item): item is NavigationConversation => item.kind === "conversation")
  const repositories = items.filter((item): item is NavigationRepository => item.kind === "repository")
  const menuConversations = items.flatMap(item => item.kind === "conversation"
    ? [{ conversation: item, repositoryPath: null as string | null }]
    : item.conversations.map(conversation => ({ conversation, repositoryPath: item.path })))
  const results = menuConversations.filter(({ conversation }) =>
    conversation.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
  const selectedPresent = menuConversations.some(({ conversation }) => conversation.id === activeConversationId)
  const selectedEntry = menuConversations.find(({ conversation }) => conversation.id === activeConversationId && !conversation.opensOutsidePrimary)

  // Selection can arrive before the acknowledged catalog item. Reveal once
  // it exists; title/activity updates must preserve a user's manual scroll.
  useLayoutEffect(() => {
    if (navigationRef.current) revealSelectedConversation(navigationRef.current)
  }, [activeConversationId, activeRepositoryPath, selectedPresent, projectsOpen, expanded])
  useLayoutEffect(() => {
    const root = navigationRef.current
    if (!root) return
    return installSelectedConversationSticky(root, setStickyEdge)
  }, [activeConversationId, activeRepositoryPath, selectedPresent, projectsOpen, expanded, collapsedRepositories])
  // The edge slot replaces only the visible controls. Keep an already-open
  // action menu anchored to the currently visible row, including on unpin.
  useLayoutEffect(() => {
    if (conversationActionsOpen !== activeConversationId) return
    if (conversationActionsAnchor.current?.closest(".left-panel__conversation-menu")) return
    const anchor = navigationRef.current?.querySelector<HTMLButtonElement>(stickyEdge
      ? ".left-panel__sticky-conversation .left-panel__conversation-actions-button"
      : ".left-panel__nav .left-panel__conversation-row:has(> .left-panel__conversation.is-active) .left-panel__conversation-actions-button")
    if (anchor) {
      conversationActionsAnchor.current = anchor
      setConversationActionsPosition(actionMenuPosition(anchor))
    }
  }, [stickyEdge, activeConversationId, conversationActionsOpen])

  // Repository membership does not imply a conversation. Empty repositories
  // remain navigable and only an explicit first Send may materialize one.

  const selectConversation = (id: string, repositoryPath: string | null) => {
    // Vendor conversations open in their own surface. They must not steal
    // the primary conversation highlight while the Host opens that surface.
    const external = menuConversations.some(item => item.conversation.id === id
      && item.conversation.opensOutsidePrimary)
    if (!external) state.open(id, repositoryPath)
    requestBuffer.push({ type: "select_conversation", conversationId: id, repositoryPath })
    setConversationMenuOpen(false)
    setConversationActionsOpen(null)
  }
  const create = (path: string | null) => {
    requestBuffer.push({ type: "new_conversation", repositoryPath: path })
    setConversationMenuOpen(false)
    setConversationActionsOpen(null)
  }
  const toggleRepository = (path: string) => {
    setCollapsedRepositories(current => {
      const next = new Set(current)
      const id = key(path)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      onCollapsedRepositoriesChange?.([...next])
      return next
    })
  }
  const errorMessage = (cause: unknown, fallback: string) => typeof cause === "object" && cause !== null
    && "message" in cause && typeof cause.message === "string" ? cause.message : fallback
  const toggleConversationActions = (conversation: NavigationConversation, button: HTMLButtonElement) => {
    if (conversationActionsOpen === conversation.id) {
      conversationActionsAnchor.current = null
      setConversationActionsOpen(null)
      return
    }
    conversationActionsAnchor.current = button
    setConversationActionsPosition(actionMenuPosition(button))
    setDeleteError(null)
    setCopyPathError(null)
    setConversationActionsOpen(conversation.id)
  }
  const openRename = (conversation: NavigationConversation) => {
    conversationActionsAnchor.current = null
    setConversationActionsOpen(null)
    setRenameError("")
    setRenameValue(conversation.title)
    setRenameTarget(conversation)
  }
  const deleteConversation = async (conversation: NavigationConversation) => {
    if (deletingConversationId || running(conversation)) return
    setDeletingConversationId(conversation.id)
    setDeleteError(null)
    try {
      await requestBuffer.push({ type: "delete_conversation", conversationId: conversation.id })
      conversationActionsAnchor.current = null
      setConversationActionsOpen(current => current === conversation.id ? null : current)
    } catch (cause) {
      setDeleteError({ conversationId: conversation.id,
        message: errorMessage(cause, t("nav.deleteFailed")) })
    } finally { setDeletingConversationId(null) }
  }
  const copyDatabasePath = async (conversation: NavigationConversation) => {
    if (copyingPathId !== null) return
    if (typeof conversation.id !== "string" || !conversation.id.trim()) {
      setCopyPathError({ conversationId: conversation.id, message: t("nav.missingConversationId") })
      return
    }
    setCopyingPathId(conversation.id)
    setCopyPathError(null)
    try {
      await requestBuffer.push({ type: "copy_conversation_database_path", conversationId: conversation.id })
      conversationActionsAnchor.current = null
      setConversationActionsOpen(current => current === conversation.id ? null : current)
    } catch (cause) {
      setCopyPathError({ conversationId: conversation.id,
        message: errorMessage(cause, t("nav.copyDatabasePathFailed")) })
    } finally { setCopyingPathId(null) }
  }
  const conversationActions = (conversation: NavigationConversation, ownsMenu = true) => {
    const menu = <div className="left-panel__conversation-actions-menu" role="menu"
      style={{ top: conversationActionsPosition.top, left: conversationActionsPosition.left,
        width: conversationActionsPosition.width }}>
      {canOpenInSidebar && <button type="button" role="menuitem" onClick={() => {
        conversationActionsAnchor.current = null
        setConversationActionsOpen(null)
        void requestBuffer.push({ type: "open_conversation_in_sidebar", conversationId: conversation.id })
      }}><Icon name="plus" size={15}/><span>{t("nav.openWithSidebar")}</span></button>}
      <button type="button" role="menuitem" onClick={() => openRename(conversation)}>
        <Icon name="pencil" size={15}/><span>{t("nav.rename")}</span>
      </button>
      <button type="button" role="menuitem" onClick={() => {
        conversationActionsAnchor.current = null
        setConversationActionsOpen(null)
        void requestBuffer.push({ type: "copy_conversation_title", conversationId: conversation.id })
      }}>
        <Icon name="copy" size={15}/><span>{t("nav.copyName")}</span>
      </button>
      <button type="button" role="menuitem" disabled={copyingPathId !== null}
        onClick={() => { void copyDatabasePath(conversation) }}>
        <Icon name="copy" size={15}/><span>{t("nav.copyDatabasePath")}</span>
      </button>
      <button type="button" role="menuitem" disabled={!!running(conversation) || !!deletingConversationId}
        title={running(conversation) ? t("nav.stopBeforeDelete") : undefined}
        onClick={() => { void deleteConversation(conversation) }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/>
        </svg><span>{deletingConversationId === conversation.id ? t("nav.deleting") : t("nav.delete")}</span>
      </button>
      {copyPathError?.conversationId === conversation.id && <p role="alert" className="left-panel__conversation-delete-error">
        {copyPathError.message}
      </p>}
      {deleteError?.conversationId === conversation.id && <p role="alert" className="left-panel__conversation-delete-error">
        {deleteError.message}
      </p>}
    </div>
    return <span className="left-panel__conversation-actions">
      <button type="button" className="left-panel__conversation-actions-button"
        aria-label={t("nav.actions", { name: conversation.title })} aria-haspopup="menu"
        aria-expanded={conversationActionsOpen === conversation.id}
        onClick={event => toggleConversationActions(conversation, event.currentTarget)}>
        <Icon name="dots" size={16}/>
      </button>
      {ownsMenu && conversationActionsOpen === conversation.id && typeof document !== "undefined"
        ? createPortal(menu, document.body) : null}
    </span>
  }
  const renderConversationRow = (conversation: NavigationConversation, repositoryPath: string | null, pinned = false) => {
    const active = !conversation.opensOutsidePrimary && activeConversationId === conversation.id
    return <div key={conversation.id} className={`left-panel__conversation-row${pinned ? " left-panel__sticky-conversation" : ""}`}
      data-sticky-edge={pinned ? stickyEdge : undefined}
      inert={!pinned && active && stickyEdge !== null ? true : undefined}>
      <button type="button" className={`left-panel__conversation left-panel__project-conversation ${active ? "is-active" : ""}`}
        title={conversation.title} onClick={() => selectConversation(conversation.id, repositoryPath)}>
        {repositoryPath !== null ? <span className="left-panel__project-conversation-title-viewport">
          <span className="left-panel__conversation-name">
            {conversation.icon}<ConversationTitle title={conversation.title}/>
            {running(conversation) && <ConversationActivityIcon/>}
          </span>
        </span> : <span className="left-panel__conversation-name">
          {conversation.icon}<ConversationTitle title={conversation.title}/>
          {running(conversation) && <ConversationActivityIcon/>}
        </span>}
      </button>{conversationActions(conversation, pinned || !active || stickyEdge === null)}
    </div>
  }
  const confirmRename = async () => {
    if (!renameTarget || renameBusy) return
    const title = renameValue.trim()
    if (!title) { setRenameError(t("nav.emptyName")); return }
    if (title.length > 100) { setRenameError(t("nav.longName")); return }
    setRenameBusy(true); setRenameError("")
    try {
      await requestBuffer.push({ type: "rename_conversation", conversationId: renameTarget.id, title })
      setRenameTarget(null)
    } catch (cause) {
      setRenameError(errorMessage(cause, t("nav.renameFailed")))
    } finally { setRenameBusy(false) }
  }
  const content = <aside className="left-panel" aria-label={t("nav.projects")}
    style={{
      "--hh-repository-font": textAppearance.repository.fontFamily || undefined,
      "--hh-repository-color": textAppearance.repository.color || undefined,
      "--hh-conversation-font": textAppearance.conversation.fontFamily || undefined,
      "--hh-conversation-color": textAppearance.conversation.color || undefined,
    } as React.CSSProperties}
    ref={embedded ? navigationRef : undefined}>
      <header className="left-panel__header">
        <div className="left-panel__brand">
          {brandLogoSrc && <img className="left-panel__brand-logo" src={brandLogoSrc} alt=""/>}
          <strong className="left-panel__title">Homegrowth Harness</strong>
        </div>
      </header>

      <div className="left-panel__actions" aria-label={t("nav.chatActions")}>
        <div className="left-panel__conversation-menu-anchor">
          <button className="left-panel__action-button left-panel__conversation-menu-button"
            type="button" aria-haspopup="dialog" aria-expanded={conversationMenuOpen}
            onClick={() => { setConversationMenuOpen(!conversationMenuOpen); setSearch("") }}>
            <Icon name="messages-square" size={18}/><span>{t("nav.chat")}</span>
          </button>
          {conversationMenuOpen && <div className="left-panel__conversation-menu" role="dialog" aria-label={t("nav.chat")}>
            <div className="left-panel__conversation-menu-toolbar">
              <Icon name="search" size={16}/>
              <input className="left-panel__conversation-search-input" autoFocus
                type="search" aria-label={t("nav.findChat")} placeholder={t("nav.findChat")}
                value={search} onChange={(event) => setSearch(event.currentTarget.value)}/>
              <button className="left-panel__conversation-new-button" type="button"
                title={t("nav.newChat")} aria-label={t("nav.newChat")} onClick={() => create(null)}>
                <Icon name="square-pen" size={16}/>
              </button>
            </div>
            <div className="left-panel__conversation-list" aria-label={t("nav.chatList")}>
              {results.length === 0 && <p className="left-panel__conversation-empty">{t("nav.noChat")}</p>}
              {results.map(({ conversation, repositoryPath }) => <div key={conversation.id} className="left-panel__conversation-row"><button type="button"
                className={`left-panel__conversation ${!conversation.opensOutsidePrimary && activeConversationId === conversation.id ? "is-active" : ""}`}
                title={conversation.title} onClick={() => selectConversation(conversation.id, repositoryPath)}>
                <span className="left-panel__conversation-name">
                  {conversation.icon}<ConversationTitle title={conversation.title} menu/>
                  {running(conversation) && <ConversationActivityIcon/>}
                </span>
                <span className="left-panel__conversation-meta">{conversation.createdAtLabel ?? ""}</span>
              </button>{conversationActions(conversation)}</div>)}
            </div>
          </div>}
        </div>
      </div>

      {onOpenMcp && <button type="button" className="left-panel__action-button" onClick={onOpenMcp}>
        <span aria-hidden="true">⌘</span><span>{t("rail.mcp")}</span>
      </button>}
      {onOpenPersonalization && <button type="button" className="left-panel__action-button"
        onClick={onOpenPersonalization}><PersonalizationIcon size={18}/><span>{t("rail.personalization")}</span></button>}
      <div className="left-panel__scroll-region">
        <nav className="left-panel__nav" aria-label={t("nav.projects")}>
          {plainConversations.length > 0 && <section className="left-panel__projects-section" aria-label="Đoạn chat">
            <div className="left-panel__projects-heading">
              <span className="left-panel__section-label">{t("nav.chat")}</span>
            </div>
            <div className="left-panel__project-list">
              {plainConversations.map(conversation => renderConversationRow(conversation, null))}
            </div>
          </section>}
          <section className="left-panel__projects-section" aria-label={t("nav.projects")}>
            <div className="left-panel__projects-heading">
              <button className={`left-panel__projects-toggle left-panel__section-toggle ${projectsOpen ? "" : "is-collapsed"}`}
                type="button" aria-expanded={projectsOpen} onClick={() => setProjectsOpen(!projectsOpen)}>
                <span className="left-panel__section-label">{t("nav.projects")}</span>
                <Icon name="down" size={14} className="iicon-left-panel-section-chevron"/>
              </button>
              <div className="left-panel__projects-tools">
                <button className="left-panel__project-add-button" type="button"
                  title={t("nav.addRepository")} aria-label={t("nav.addRepository")}
                  onClick={() => requestBuffer.push({ type: "add_repo" })}>
                  <Icon name="plus" size={15}/>
                </button>
              </div>
            </div>
            <div className="left-panel__project-list hh-project-list-fold" data-expanded={projectsOpen} inert={!projectsOpen}>
              {repositories.map((repository, repositoryIndex) => {
                const showAll = expanded.has(key(repository.path))
                const collapsed = collapsedRepositories.has(key(repository.path))
                const conversationListId = `left-panel-repo-conversations-${repositoryIndex}`
                return <section key={repository.path}
                  className={`left-panel__project-group ${isSamePath(activeRepositoryPath, repository.path) ? "is-active" : ""}`}
                  data-project-path={repository.path}>
                  <div className="left-panel__project-row" title={repository.path}>
                    <button type="button" className="left-panel__project-name-wrap left-panel__project-toggle"
                      aria-label={`${collapsed ? "Mở rộng" : "Thu gọn"} hội thoại: ${repository.name}`}
                      aria-expanded={!collapsed} aria-controls={conversationListId}
                      onClick={() => toggleRepository(repository.path)}>
                      <Icon name="folder-open" size={16} className="iicon-left-panel-project-folder"/>
                      <span className="left-panel__project-name-stack">
                        <span className="left-panel__project-name">{repository.name}</span>
                        <Icon name="down" size={14} className={`left-panel__project-chevron${collapsed ? " is-collapsed" : ""}`}/>
                      </span>
                    </button>
                    <span className="left-panel__project-actions">
                      <button className="left-panel__project-new-chat" type="button"
                        title={t("nav.newChat")} aria-label={`${t("nav.newChat")}: ${repository.name}`}
                        onClick={() => create(repository.path)}>
                        <Icon name="square-pen" size={14}/>
                      </button>
                    </span>
                  </div>
                  <div id={conversationListId} className="left-panel__project-conversations" hidden={collapsed}>
                    <div className={`left-panel__project-conversation-viewport ${showAll ? "is-expanded" : "is-collapsed"}`}>
                      <div className="left-panel__project-conversation-list">
                        {repository.conversations.map(conversation => renderConversationRow(conversation, repository.path))}
                      </div>
                    </div>
                    {repository.conversations.length > PREVIEW_LIMIT && <button type="button"
                      className="left-panel__project-show-more" aria-expanded={showAll}
                      onClick={() => setExpanded((current) => {
                        const next = new Set(current)
                        if (next.has(key(repository.path))) next.delete(key(repository.path))
                        else next.add(key(repository.path))
                        return next
                      })}>{showAll ? t("nav.showLess") : t("nav.showMore")}</button>}
                  </div>
                </section>
              })}
            </div>
          </section>
          {stickyEdge && selectedEntry && renderConversationRow(selectedEntry.conversation, selectedEntry.repositoryPath, true)}
        </nav>
      </div>

      <dialog ref={renameDialog} className="left-panel__rename-dialog" aria-labelledby="rename-conversation-title"
        aria-describedby="rename-conversation-description" onCancel={event => {
          event.preventDefault(); if (!renameBusy) setRenameTarget(null)
        }}>
        <h2 id="rename-conversation-title">{t("nav.renameTitle")}</h2>
        <p id="rename-conversation-description">{t("nav.renameDescription")}</p>
        <input type="text" autoFocus maxLength={100} value={renameValue} aria-label={t("nav.conversationName")}
          onChange={event => setRenameValue(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void confirmRename() } }}/>
        {renameError && <p role="alert">{renameError}</p>}
        <div className="left-panel__rename-dialog-actions">
          <button type="button" autoFocus disabled={renameBusy} onClick={() => setRenameTarget(null)}>{t("nav.cancel")}</button>
          <button type="button" disabled={renameBusy} onClick={() => { void confirmRename() }}>
            {renameBusy ? t("nav.saving") : t("nav.save")}
          </button>
        </div>
      </dialog>

    </aside>
  return embedded ? content : <div className="left-panel-host" ref={navigationRef}>{content}</div>
}

// Split frame shares the same navigation owner and components.
/** In Desktop, all physical panels are Host-owned slots. This local frame is
 * reserved for standalone SDK rendering, never a Desktop fallback. */
export function ConversationSplitLayout({ navigation, children, navigationLoading = false, applicationView,
  rightPanel, extensionRailOpen = false, topbarSlotId, hostSlots,
  onWorkspaceFrameChange, onLayoutStateChange, navigationVisibility, hideNavigationToggle = false,
  onNavigationVisibilityCommitted }: {
  navigation: ConversationNavigationProps
  children: ReactNode
  navigationLoading?: boolean
  applicationView?: { name:"mcp" | "personalization"; onHome: () => void; content:ReactNode }
  rightPanel?: { loading:boolean }
  extensionRailOpen?: boolean
  topbarSlotId?: string
  /** Host-issued outlets for the main workspace. No extension-created frame. */
  hostSlots?: { rail: string; navigation: string; chat: string; application: string }
  onWorkspaceFrameChange?: (state: { view: "home" | "mcp" | "personalization"; navigationOpen: boolean }) => void
  /** Caller bridges presentation layout to its Host; SDK knows no global bridge. */
  onLayoutStateChange?: (state: { panel: "closed" | "loading" | "ready"; rail: boolean }) => void
  /** An independently mounted frontend may accept a public visibility command.
   * The caller acknowledges it only after this layout commits the state. */
  navigationVisibility?: boolean
  hideNavigationToggle?: boolean
  onNavigationVisibilityCommitted?: (visible: boolean) => void
}) {
  const frame = useRef<HTMLDivElement>(null)
  const [localVisible, setVisible] = useState(() => {
    try { return typeof localStorage === "undefined" || localStorage.getItem("hh.ui.navigation.open") !== "false" }
    catch { return true }
  })
  const visible = navigationVisibility ?? localVisible
  const { onOpenMcp, onOpenPersonalization, ...conversationNavigation } = navigation
  const view = applicationView?.name ?? "home"
  const panel = !rightPanel ? "closed" : rightPanel.loading ? "loading" : "ready"
  useLayoutEffect(() => !hostSlots && frame.current ? installConversationSplitter(frame.current) : undefined, [hostSlots])
  useLayoutEffect(() => {
    if (hostSlots) onWorkspaceFrameChange?.({ view, navigationOpen: visible })
  }, [hostSlots, view, visible, onWorkspaceFrameChange])
  useLayoutEffect(() => {
    try { localStorage.setItem("hh.ui.navigation.open", String(visible)) } catch { /* Optional preference. */ }
  }, [visible])
  useLayoutEffect(() => {
    if (navigationVisibility !== undefined && frame.current?.dataset.navigationOpen === String(visible))
      onNavigationVisibilityCommitted?.(visible)
  }, [navigationVisibility, visible, onNavigationVisibilityCommitted])
  useLayoutEffect(() => {
    onLayoutStateChange?.({ panel, rail: extensionRailOpen })
  }, [panel, extensionRailOpen, onLayoutStateChange])
  const toggle = hideNavigationToggle ? null : <ConversationNavigationToggle visible={visible} onToggle={() => setVisible(value => !value)}/>
  const topbar = topbarSlotId && typeof document !== "undefined" ? document.getElementById(topbarSlotId) : null
  if (topbarSlotId && !topbar) throw { source: "chat_workspace", operation: "mount_topbar",
    type: "state_error", message: "Granted workspace topbar outlet is missing", data: [{ slot_id: topbarSlotId }], causes: [] }
  if (hostSlots) {
    const target = (name: keyof typeof hostSlots) => {
      const id = hostSlots[name]
      const element = typeof document === "undefined" ? null : document.getElementById(id)
      if (!element) throw { source: "chat_workspace", operation: "mount_workspace_panel",
        type: "state_error", message: "Granted Host workspace panel is missing",
        data: [{ slot: name, slot_id: id }], causes: [] }
      return element
    }
    return <>
      {topbar && createPortal(toggle, topbar)}
      {createPortal(<HomeRail onOpenMcp={onOpenMcp} onOpenPersonalization={onOpenPersonalization}
        onOpenHome={applicationView?.onHome} activeView={view} embedded/>, target("rail"))}
      {createPortal(navigationLoading ? <ConversationNavigationSkeleton/> :
        <ConversationNavigation {...conversationNavigation} embedded/>, target("navigation"))}
      {createPortal(<NavigationVisibilityContext.Provider value={visible}>
        {children}
      </NavigationVisibilityContext.Provider>, target("chat"))}
      {applicationView && createPortal(applicationView.content, target("application"))}
    </>
  }
  return <div className="hh-workspace-frame">
    {toggle && (topbar ? createPortal(toggle, topbar) : <header className="hh-workspace-topbar">{toggle}</header>)}
    <div className="hh-ui hh-chat-layout" ref={frame} data-navigation-open={visible} data-application-view={view}>
      <HomeRail onOpenMcp={onOpenMcp} onOpenPersonalization={onOpenPersonalization}
        onOpenHome={applicationView?.onHome} activeView={view}/>
      <div className="left-panel-host" inert={view !== "home" || !visible}
        aria-hidden={view !== "home" || !visible}>
        {navigationLoading ? <ConversationNavigationSkeleton/> : <ConversationNavigation {...conversationNavigation} embedded/>}
      </div>
      <div className="hh-navigation-split" role="separator" aria-label="Thay đổi độ rộng thanh điều hướng"
        aria-orientation="vertical" tabIndex={0}><span className="hh-navigation-split-line" aria-hidden="true"/></div>
      <div className="hh-chat-pane" inert={view !== "home"} aria-hidden={view !== "home"}>
        <NavigationVisibilityContext.Provider value={visible}>{children}</NavigationVisibilityContext.Provider>
      </div>
      {applicationView && <div className="hh-application-view">{applicationView.content}</div>}
    </div>
  </div>
}
