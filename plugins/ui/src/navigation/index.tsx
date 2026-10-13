import { useState } from "react"
import { Icon } from "../icons.js"
import "./LeftPanel.css"
import "./LeftPanelConversationMenu.css"
import "./styles.css"

/** Presentation-only navigation data. No filesystem, persistence, IPC or Host. */
export type NavigationConversation = {
  id: string
  title: string
  repositoryPath: string | null
  createdAtLabel?: string
}
export type NavigationRepository = { path: string; name: string }
export type ConversationNavigationProps = {
  repositories: readonly NavigationRepository[]
  conversations: readonly NavigationConversation[]
  activeConversationId: string | null
  activeRepositoryPath?: string | null
  onSelectConversation(id: string): void
  onNewConversation(repositoryPath: string | null): void
  onAddRepository?(): void
  onExploreRepository?(repositoryPath: string): void
  onOpenLibrary?(): void
  onOpenSettings?(): void
}

const PREVIEW_LIMIT = 5 // D:/md_ai/src/renderer/shell/navigation/LeftPanel.ts
const key = (path: string) => path.replace(/\\/g, "/").toLowerCase().replace(/\/$/, "")
const isSamePath = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && key(a) === key(b)

export function ConversationNavigation({
  repositories, conversations, activeConversationId, activeRepositoryPath,
  onSelectConversation, onNewConversation, onAddRepository, onExploreRepository,
  onOpenLibrary, onOpenSettings,
}: ConversationNavigationProps) {
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const plainConversations = conversations.filter((conversation) => !conversation.repositoryPath)
  const results = plainConversations.filter((conversation) =>
    conversation.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))

  const selectConversation = (id: string) => {
    onSelectConversation(id)
    setConversationMenuOpen(false)
  }
  const create = (path: string | null) => {
    onNewConversation(path)
    setConversationMenuOpen(false)
  }
  return <div className="left-panel-host">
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
              {results.map((conversation) => <button key={conversation.id} type="button"
                className={`left-panel__conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                onClick={() => selectConversation(conversation.id)}>
                <span className="left-panel__conversation-title">{conversation.title}</span>
                <span className="left-panel__conversation-meta">{conversation.createdAtLabel ?? ""}</span>
              </button>)}
            </div>
          </div>}
        </div>
      </div>

      <div className="left-panel__scroll-region">
        <nav className="left-panel__nav" aria-label="Dự án">
          <section className="left-panel__projects-section" aria-label="Dự án">
            <div className="left-panel__projects-heading">
              <button className={`left-panel__projects-toggle left-panel__section-toggle ${projectsOpen ? "" : "is-collapsed"}`}
                type="button" aria-expanded={projectsOpen} onClick={() => setProjectsOpen(!projectsOpen)}>
                <span className="left-panel__section-label">Dự án</span>
                <Icon name="down" size={14} className="iicon-left-panel-section-chevron"/>
              </button>
              {onAddRepository && <div className="left-panel__projects-tools">
                <button className="left-panel__project-add-button" type="button"
                  title="Thêm repository" aria-label="Thêm repository"
                  aria-expanded={addMenuOpen} onClick={() => setAddMenuOpen(!addMenuOpen)}>
                  <Icon name="plus" size={15}/>
                </button>
                {addMenuOpen && <div className="left-panel__project-add-menu" role="menu">
                  <button className="left-panel__project-add-menu-item" type="button"
                    role="menuitem" onClick={() => { setAddMenuOpen(false); onAddRepository() }}>
                    Thêm repository
                  </button>
                </div>}
              </div>}
            </div>
            {projectsOpen && <div className="left-panel__project-list">
              {repositories.map((repository) => {
                const items = conversations.filter((conversation) => isSamePath(conversation.repositoryPath, repository.path))
                const ordered = [...items].sort((a, b) =>
                  (a.id === activeConversationId ? -1 : 0) - (b.id === activeConversationId ? -1 : 0))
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
                      {onExploreRepository && <button className="left-panel__project-explorer" type="button"
                        title="Explorer" aria-label={`Mở Explorer của ${repository.name}`}
                        onClick={() => onExploreRepository(repository.path)}>
                        <Icon name="compass" size={14}/>
                      </button>}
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
                        {ordered.map((conversation) => <button type="button" key={conversation.id}
                          className={`left-panel__conversation left-panel__project-conversation ${activeConversationId === conversation.id ? "is-active" : ""}`}
                          title={conversation.title} onClick={() => selectConversation(conversation.id)}>
                          <span className="left-panel__project-conversation-title-viewport">
                            <span className="left-panel__conversation-title-text">{conversation.title}</span>
                          </span>
                        </button>)}
                      </div>
                    </div>
                    {items.length > PREVIEW_LIMIT && <button type="button"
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

      <footer className="left-panel__footer">
        {onOpenLibrary && <button className="left-panel__footer-button" type="button" onClick={onOpenLibrary}>
          <Icon name="book-open" size={17}/><span>Thư viện</span>
        </button>}
        {onOpenSettings && <button className="left-panel__footer-button" type="button" onClick={onOpenSettings}>
          <Icon name="settings" size={17}/><span>Cài đặt</span>
        </button>}
      </footer>
    </aside>
  </div>
}
