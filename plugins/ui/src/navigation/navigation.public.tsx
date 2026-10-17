import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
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
  | { type: "select_conversation"; conversationId: string; repositoryPath: string | null }
export type ConversationNavigationRequestBuffer = {
  push(request: ConversationNavigationRequest): void
}
export type ConversationNavigationProps = {
  items: readonly ConversationNavigationItem[]
  state: ConversationNavigationState
  requestBuffer: ConversationNavigationRequestBuffer
  activity?: ConversationActivityState
}

const PREVIEW_LIMIT = 5 // D:/md_ai/src/renderer/shell/navigation/LeftPanel.ts
const key = (path: string) => path.replace(/\\/g, "/").toLowerCase().replace(/\/$/, "")
const isSamePath = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && key(a) === key(b)

export function ConversationNavigation({
  items, state, requestBuffer, activity,
}: ConversationNavigationProps) {
  useSyncExternalStore(activity?.subscribe ?? (() => () => {}), activity?.revision ?? (() => 0), () => 0)
  const running = (conversation: NavigationConversation) => activity?.isRunning(conversation.id) ?? conversation.running
  const selection = useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot)
  const activeConversationId = selection.conversationId
  const activeRepositoryPath = selection.repositoryPath
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [addMenuOpen, setAddMenuOpen] = useState(false)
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
  }
  const create = (path: string | null) => {
    requestBuffer.push({ type: "new_conversation", repositoryPath: path })
    setConversationMenuOpen(false)
  }
  return <div className="left-panel-host" ref={navigationRef}>
    <aside className="left-panel" aria-label="Thanh điều hướng bên trái">
      <header className="left-panel__header"><strong className="left-panel__title">Homegrowh</strong></header>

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
              {results.map(({ conversation, repositoryPath }) => <button key={conversation.id} type="button"
                className={`left-panel__conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                title={conversation.title} onClick={() => selectConversation(conversation.id, repositoryPath)}>
                <span className="left-panel__conversation-name">
                  <span className="left-panel__conversation-title">{conversation.title}</span>
                  {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                </span>
                <span className="left-panel__conversation-meta">{conversation.createdAtLabel ?? ""}</span>
              </button>)}
            </div>
          </div>}
        </div>
      </div>

      <div className="left-panel__scroll-region">
        <nav className="left-panel__nav" aria-label="Dự án">
          {plainConversations.length > 0 && <section className="left-panel__projects-section" aria-label="Đoạn chat">
            <div className="left-panel__projects-heading">
              <span className="left-panel__section-label">Đoạn chat</span>
            </div>
            <div className="left-panel__project-list">
              {plainConversations.map((conversation) => <button key={conversation.id} type="button"
                className={`left-panel__conversation left-panel__project-conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                title={conversation.title} onClick={() => selectConversation(conversation.id, null)}>
                <span className="left-panel__conversation-name">
                  <span className="left-panel__conversation-title-text">{conversation.title}</span>
                  {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                </span>
              </button>)}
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
                  aria-expanded={addMenuOpen} onClick={() => setAddMenuOpen(!addMenuOpen)}>
                  <Icon name="plus" size={15}/>
                </button>
                {addMenuOpen && <div className="left-panel__project-add-menu" role="menu">
                  <button className="left-panel__project-add-menu-item" type="button"
                    role="menuitem" onClick={() => { setAddMenuOpen(false); requestBuffer.push({ type: "add_repo" }) }}>
                    Thêm repository
                  </button>
                </div>}
              </div>
            </div>
            {projectsOpen && <div className="left-panel__project-list">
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
                        {repository.conversations.map((conversation) => <button type="button" key={conversation.id}
                          className={`left-panel__conversation left-panel__project-conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                          title={conversation.title} onClick={() => selectConversation(conversation.id, repository.path)}>
                          <span className="left-panel__project-conversation-title-viewport">
                            <span className="left-panel__conversation-name">
                              <span className="left-panel__conversation-title-text">{conversation.title}</span>
                              {running(conversation) && <span className="left-panel__activity-spinner" role="status" aria-label="Đang hoạt động"/>}
                            </span>
                          </span>
                        </button>)}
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
            </div>}
          </section>
        </nav>
      </div>

    </aside>
  </div>
}
