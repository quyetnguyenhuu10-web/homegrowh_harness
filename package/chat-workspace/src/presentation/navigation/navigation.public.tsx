import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { Icon } from "../icons.js"
import type { ConversationNavigationState } from "./state.public.js"
import type { ConversationActivityState } from "./activity.public.js"
import { revealSelectedConversation } from "./visibility.js"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./LeftPanel.css"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./LeftPanelConversationMenu.css"
// oxlint-disable-next-line import/no-unassigned-import -- navigation stylesheet is bundled for its CSS side effect
import "./styles.css"

/** One caller-defined entry: navigation never discovers or joins conversations. */
export type NavigationConversation = {
  kind: "conversation"
  id: string
  title: string
  createdAtLabel?: string
  running?: boolean
}
export type NavigationRepository = {
  kind: "repository"
  path: string
  name: string
  /** In display order. Caller owns membership, ordering and activity state. */
  conversations: readonly NavigationConversation[]
}
export type ConversationNavigationItem = NavigationConversation | NavigationRepository
export type ConversationNavigationRequest =
  | { type: "add_repo" }
  | { type: "new_conversation"; repositoryPath: string | null }
  | { type: "create_conversation"; repositoryPath: string }
  | { type: "rename_conversation"; conversationId: string; title: string }
  | { type: "delete_conversation"; conversationId: string }
  | { type: "copy_conversation_title"; conversationId: string }
  | { type: "select_conversation"; conversationId: string; repositoryPath: string | null }
export type ConversationNavigationRequestBuffer = {
  push(request: ConversationNavigationRequest): void | Promise<void>
}
export type ConversationNavigationProps = {
  items: readonly ConversationNavigationItem[]
  state: ConversationNavigationState
  requestBuffer: ConversationNavigationRequestBuffer
  activity?: ConversationActivityState
  onOpenMcp?: () => void
  brandLogoSrc?: string
  /** Render contents in the navigation frame provided by Desktop Host. */
  embedded?: boolean
}

const PREVIEW_LIMIT = 5 // D:/md_ai/src/renderer/shell/navigation/LeftPanel.ts
const key = (path: string) => path.replace(/\\/g, "/").toLowerCase().replace(/\/$/, "")
const isSamePath = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && key(a) === key(b)

export function ConversationNavigation({
  items, state, requestBuffer, activity, brandLogoSrc, onOpenMcp, embedded = false,
}: ConversationNavigationProps) {
  useSyncExternalStore(activity?.subscribe ?? (() => () => {}), activity?.revision ?? (() => 0), () => 0)
  const running = (conversation: NavigationConversation) => activity?.isRunning(conversation.id) ?? conversation.running
  const selection = useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot)
  const activeConversationId = selection.conversationId
  const activeRepositoryPath = selection.repositoryPath
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false)
  const [conversationActionsOpen, setConversationActionsOpen] = useState<string | null>(null)
  const [conversationActionsPosition, setConversationActionsPosition] = useState({ top: 0, left: 0 })
  const conversationActionsAnchor = useRef<HTMLButtonElement | null>(null)
  const [renameTarget, setRenameTarget] = useState<NavigationConversation | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameError, setRenameError] = useState("")
  const renameDialog = useRef<HTMLDialogElement>(null)
  const [deleteTarget, setDeleteTarget] = useState<NavigationConversation | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState("")
  const deleteDialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (renameTarget) renameDialog.current?.showModal()
    else renameDialog.current?.close()
  }, [renameTarget])
  useEffect(() => {
    if (deleteTarget) deleteDialog.current?.showModal()
    else deleteDialog.current?.close()
  }, [deleteTarget])
  useEffect(() => {
    if (!conversationActionsOpen) return
    const updatePosition = () => {
      const anchor = conversationActionsAnchor.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const width = 176, height = 112
      setConversationActionsPosition({
        top: Math.round(window.innerHeight - rect.bottom >= height + 8
          ? rect.bottom + 4 : Math.max(8, rect.top - height - 4)),
        left: Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))),
      })
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("scroll", updatePosition, true)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("scroll", updatePosition, true)
    }
  }, [conversationActionsOpen])
  const [search, setSearch] = useState("")
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const navigationRef = useRef<HTMLDivElement>(null)
  const plainConversations = items.filter((item): item is NavigationConversation => item.kind === "conversation")
  const repositories = items.filter((item): item is NavigationRepository => item.kind === "repository")
  const menuConversations = items.flatMap(item => item.kind === "conversation"
    ? [{ conversation: item, repositoryPath: null as string | null }]
    : item.conversations.map(conversation => ({ conversation, repositoryPath: item.path })))
  const results = menuConversations.filter(({ conversation }) =>
    conversation.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
  const selectedPresent = menuConversations.some(({ conversation }) => conversation.id === activeConversationId)

  // Selection can arrive before the acknowledged catalog item. Reveal once
  // it exists; title/activity updates must preserve a user's manual scroll.
  useLayoutEffect(() => {
    if (navigationRef.current) revealSelectedConversation(navigationRef.current)
  }, [activeConversationId, activeRepositoryPath, selectedPresent, projectsOpen, expanded])

  // A repository first appearing without conversations needs a durable ID
  // allocated by the caller. Emit only once while it stays empty.
  useEffect(() => {
    state.requestMissingConversations(
      repositories.map(repo => ({ path: repo.path, hasConversations: repo.conversations.length > 0 })),
      repositoryPath => requestBuffer.push({ type: "create_conversation", repositoryPath }),
    )
  }, [items, state, requestBuffer])

  const selectConversation = (id: string, repositoryPath: string | null) => {
    state.open(id, repositoryPath)
    requestBuffer.push({ type: "select_conversation", conversationId: id, repositoryPath })
    setConversationMenuOpen(false)
    setConversationActionsOpen(null)
  }
  const create = (path: string | null) => {
    requestBuffer.push({ type: "new_conversation", repositoryPath: path })
    setConversationMenuOpen(false)
    setConversationActionsOpen(null)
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
    const rect = button.getBoundingClientRect()
    const width = 176, height = 112
    setConversationActionsPosition({
      top: Math.round(window.innerHeight - rect.bottom >= height + 8
        ? rect.bottom + 4 : Math.max(8, rect.top - height - 4)),
      left: Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))),
    })
    setConversationActionsOpen(conversation.id)
  }
  const openRename = (conversation: NavigationConversation) => {
    conversationActionsAnchor.current = null
    setConversationActionsOpen(null)
    setRenameError("")
    setRenameValue(conversation.title)
    setRenameTarget(conversation)
  }
  const openDelete = (conversation: NavigationConversation) => {
    conversationActionsAnchor.current = null
    setConversationActionsOpen(null)
    setDeleteError("")
    setDeleteTarget(conversation)
  }
  const conversationActions = (conversation: NavigationConversation) => {
    const menu = <div className="left-panel__conversation-actions-menu" role="menu"
      style={{ top: conversationActionsPosition.top, left: conversationActionsPosition.left }}>
      <button type="button" role="menuitem" onClick={() => openRename(conversation)}>
        <Icon name="pencil" size={15}/><span>Đổi tên</span>
      </button>
      <button type="button" role="menuitem" onClick={() => {
        conversationActionsAnchor.current = null
        setConversationActionsOpen(null)
        void requestBuffer.push({ type: "copy_conversation_title", conversationId: conversation.id })
      }}>
        <Icon name="copy" size={15}/><span>Sao chép tên</span>
      </button>
      <button type="button" role="menuitem" disabled={!!running(conversation)}
        title={running(conversation) ? "Hãy dừng phiên trước khi xóa" : undefined}
        onClick={() => openDelete(conversation)}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/>
        </svg><span>Xóa</span>
      </button>
    </div>
    return <span className="left-panel__conversation-actions">
      <button type="button" className="left-panel__conversation-actions-button"
        aria-label={`Tác vụ hội thoại: ${conversation.title}`} aria-haspopup="menu"
        aria-expanded={conversationActionsOpen === conversation.id}
        onClick={event => toggleConversationActions(conversation, event.currentTarget)}>
        <Icon name="dots" size={16}/>
      </button>
      {conversationActionsOpen === conversation.id && typeof document !== "undefined"
        ? createPortal(menu, document.body) : null}
    </span>
  }
  const confirmRename = async () => {
    if (!renameTarget || renameBusy) return
    const title = renameValue.trim()
    if (!title) { setRenameError("Tên hội thoại không được để trống."); return }
    if (title.length > 100) { setRenameError("Tên hội thoại không được dài quá 100 ký tự."); return }
    setRenameBusy(true); setRenameError("")
    try {
      await requestBuffer.push({ type: "rename_conversation", conversationId: renameTarget.id, title })
      setRenameTarget(null)
    } catch (cause) {
      setRenameError(errorMessage(cause, "Không thể đổi tên hội thoại. Vui lòng thử lại."))
    } finally { setRenameBusy(false) }
  }
  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return
    setDeleteBusy(true); setDeleteError("")
    try {
      await requestBuffer.push({ type: "delete_conversation", conversationId: deleteTarget.id })
      setDeleteTarget(null)
    } catch (cause) {
      setDeleteError(errorMessage(cause, "Không thể xóa hội thoại. Vui lòng thử lại."))
    } finally { setDeleteBusy(false) }
  }
  const content = <aside className="left-panel" aria-label="Thanh điều hướng bên trái"
    ref={embedded ? navigationRef : undefined}>
      <header className="left-panel__header">
        <div className="left-panel__brand">
          {brandLogoSrc && <img className="left-panel__brand-logo" src={brandLogoSrc} alt=""/>}
          <strong className="left-panel__title">Homegrowth Harness</strong>
        </div>
      </header>

      <div className="left-panel__actions" aria-label="Tác vụ đoạn chat">
        <div className="left-panel__conversation-menu-anchor">
          <button className="left-panel__action-button left-panel__conversation-menu-button"
            type="button" aria-haspopup="dialog" aria-expanded={conversationMenuOpen}
            onClick={() => { setConversationMenuOpen(!conversationMenuOpen); setSearch("") }}>
            <Icon name="messages-square" size={18}/><span>Đoạn chat</span>
          </button>
          {conversationMenuOpen && <div className="left-panel__conversation-menu" role="dialog" aria-label="Đoạn chat">
            <div className="left-panel__conversation-menu-toolbar">
              <Icon name="search" size={16}/>
              <input className="left-panel__conversation-search-input" autoFocus
                type="search" aria-label="Tìm đoạn chat" placeholder="Tìm đoạn chat…"
                value={search} onChange={(event) => setSearch(event.currentTarget.value)}/>
              <button className="left-panel__conversation-new-button" type="button"
                title="Tạo đoạn chat mới" aria-label="Tạo đoạn chat mới" onClick={() => create(null)}>
                <Icon name="square-pen" size={16}/>
              </button>
            </div>
            <div className="left-panel__conversation-list" aria-label="Danh sách đoạn chat">
              {results.length === 0 && <p className="left-panel__conversation-empty">Không có đoạn chat</p>}
              {results.map(({ conversation, repositoryPath }) => <div key={conversation.id} className="left-panel__conversation-row"><button type="button"
                className={`left-panel__conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                title={conversation.title} onClick={() => selectConversation(conversation.id, repositoryPath)}>
                <span className="left-panel__conversation-name">
                  <span className="left-panel__conversation-title">{conversation.title}</span>
                  {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                </span>
                <span className="left-panel__conversation-meta">{conversation.createdAtLabel ?? ""}</span>
              </button>{conversationActions(conversation)}</div>)}
            </div>
          </div>}
        </div>
      </div>

      {onOpenMcp && <button type="button" className="left-panel__action-button" onClick={onOpenMcp}>
        <span aria-hidden="true">⌘</span><span>MCP</span>
      </button>}
      <div className="left-panel__scroll-region">
        <nav className="left-panel__nav" aria-label="Dự án">
          {plainConversations.length > 0 && <section className="left-panel__projects-section" aria-label="Đoạn chat">
            <div className="left-panel__projects-heading">
              <span className="left-panel__section-label">Đoạn chat</span>
            </div>
            <div className="left-panel__project-list">
              {plainConversations.map((conversation) => <div key={conversation.id} className="left-panel__conversation-row"><button type="button"
                className={`left-panel__conversation left-panel__project-conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                title={conversation.title} onClick={() => selectConversation(conversation.id, null)}>
                <span className="left-panel__conversation-name">
                  <span className="left-panel__conversation-title-text">{conversation.title}</span>
                  {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                </span>
              </button>{conversationActions(conversation)}</div>)}
            </div>
          </section>}
          <section className="left-panel__projects-section" aria-label="Dự án">
            <div className="left-panel__projects-heading">
              <button className={`left-panel__projects-toggle left-panel__section-toggle ${projectsOpen ? "" : "is-collapsed"}`}
                type="button" aria-expanded={projectsOpen} onClick={() => setProjectsOpen(!projectsOpen)}>
                <span className="left-panel__section-label">Dự án</span>
                <Icon name="down" size={14} className="iicon-left-panel-section-chevron"/>
              </button>
              <div className="left-panel__projects-tools">
                <button className="left-panel__project-add-button" type="button"
                  title="Thêm repository" aria-label="Thêm repository"
                  onClick={() => requestBuffer.push({ type: "add_repo" })}>
                  <Icon name="plus" size={15}/>
                </button>
              </div>
            </div>
            <div className="left-panel__project-list hh-project-list-fold" data-expanded={projectsOpen} inert={!projectsOpen}>
              {repositories.map((repository) => {
                const showAll = expanded.has(key(repository.path))
                return <section key={repository.path}
                  className={`left-panel__project-group ${isSamePath(activeRepositoryPath, repository.path) ? "is-active" : ""}`}
                  data-project-path={repository.path}>
                  <div className="left-panel__project-row" title={repository.path}>
                    <span className="left-panel__project-name-wrap">
                      <Icon name="folder-open" size={16} className="iicon-left-panel-project-folder"/>
                      <span className="left-panel__project-name-stack">
                        <span className="left-panel__project-name">{repository.name}</span>
                      </span>
                    </span>
                    <span className="left-panel__project-actions">
                      <button className="left-panel__project-new-chat" type="button"
                        title="Tạo đoạn chat mới" aria-label={`Tạo đoạn chat mới trong ${repository.name}`}
                        onClick={() => create(repository.path)}>
                        <Icon name="square-pen" size={14}/>
                      </button>
                    </span>
                  </div>
                  <div className="left-panel__project-conversations">
                    <div className={`left-panel__project-conversation-viewport ${showAll ? "is-expanded" : "is-collapsed"}`}>
                      <div className="left-panel__project-conversation-list">
                        {repository.conversations.map((conversation) => <div key={conversation.id} className="left-panel__conversation-row"><button type="button"
                          className={`left-panel__conversation left-panel__project-conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                          title={conversation.title} onClick={() => selectConversation(conversation.id, repository.path)}>
                          <span className="left-panel__project-conversation-title-viewport">
                            <span className="left-panel__conversation-name">
                              <span className="left-panel__conversation-title-text">{conversation.title}</span>
                              {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                            </span>
                          </span>
                        </button>{conversationActions(conversation)}</div>)}
                      </div>
                    </div>
                    {repository.conversations.length > PREVIEW_LIMIT && <button type="button"
                      className="left-panel__project-show-more" aria-expanded={showAll}
                      onClick={() => setExpanded((current) => {
                        const next = new Set(current)
                        if (next.has(key(repository.path))) next.delete(key(repository.path))
                        else next.add(key(repository.path))
                        return next
                      })}>{showAll ? "Thu gọn" : "Xem thêm"}</button>}
                  </div>
                </section>
              })}
            </div>
          </section>
        </nav>
      </div>

      <dialog ref={renameDialog} className="left-panel__rename-dialog" aria-labelledby="rename-conversation-title"
        aria-describedby="rename-conversation-description" onCancel={event => {
          event.preventDefault(); if (!renameBusy) setRenameTarget(null)
        }}>
        <h2 id="rename-conversation-title">Đổi tên hội thoại</h2>
        <p id="rename-conversation-description">Đặt tên dễ nhận biết cho cuộc trò chuyện này.</p>
        <input type="text" autoFocus maxLength={100} value={renameValue} aria-label="Tên hội thoại"
          onChange={event => setRenameValue(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void confirmRename() } }}/>
        {renameError && <p role="alert">{renameError}</p>}
        <div className="left-panel__rename-dialog-actions">
          <button type="button" autoFocus disabled={renameBusy} onClick={() => setRenameTarget(null)}>Hủy</button>
          <button type="button" disabled={renameBusy} onClick={() => { void confirmRename() }}>
            {renameBusy ? "Đang lưu…" : "Lưu"}
          </button>
        </div>
      </dialog>

      <dialog ref={deleteDialog} className="left-panel__delete-dialog" aria-labelledby="delete-conversation-title"
        aria-describedby="delete-conversation-description" onCancel={event => {
          event.preventDefault(); if (!deleteBusy) setDeleteTarget(null)
        }}>
        <h2 id="delete-conversation-title">Xóa hội thoại?</h2>
        <p id="delete-conversation-description">Xóa vĩnh viễn “{deleteTarget?.title}” cùng lịch sử và nhật ký công cụ.
          Không thể hoàn tác. Các tệp trong workspace không bị xóa.</p>
        {deleteError && <p role="alert">{deleteError}</p>}
        <div className="left-panel__delete-dialog-actions">
          <button type="button" autoFocus disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>Hủy</button>
          <button type="button" className="is-destructive" disabled={deleteBusy || !!(deleteTarget && running(deleteTarget))}
            onClick={() => { void confirmDelete() }}>{deleteBusy ? "Đang xóa…" : "Xóa hội thoại"}</button>
        </div>
      </dialog>
    </aside>
  return embedded ? content : <div className="left-panel-host" ref={navigationRef}>{content}</div>
}
