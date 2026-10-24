// oxlint-disable-next-line import/no-unassigned-import -- shared first-paint placeholders
import "./skeleton.css"
import { HomeRail } from "../navigation/home_rail.js"

/** Presentation placeholders only; never insert these into a render buffer. */
export function ChatTranscriptSkeleton({ spinnerOnly = false }: { spinnerOnly?: boolean } = {}) {
  return <div className={`hh-skeleton hh-transcript-skeleton${spinnerOnly ? " hh-transcript-skeleton--spinner" : ""}`}
    role="status" aria-label="Đang tải tin nhắn">
    {spinnerOnly ? <span className="hh-transcript-spinner" aria-hidden="true"/> : <>
      <div className="hh-skeleton-user"><span className="hh-skeleton-line"/></div>
      <div className="hh-skeleton-reply"><span className="hh-skeleton-dot"/><div>
        <span className="hh-skeleton-line"/><span className="hh-skeleton-line"/>
        <span className="hh-skeleton-line hh-skeleton-line--short"/>
      </div></div>
    </>}
  </div>
}

export function ChatComposerSkeleton() {
  return <div className="hh-skeleton hh-composer-skeleton" role="status" aria-label="Đang tải ô soạn tin">
    <div className="hh-skeleton-composer-box"><span className="hh-skeleton-line"/>
      <div className="hh-skeleton-composer-footer"><span className="hh-skeleton-line"/><span className="hh-skeleton-dot"/></div>
    </div>
  </div>
}

export function ChatContainerSkeleton() {
  return <div className="hh-chat-skeleton" aria-busy="true">
    <div className="hh-skeleton-chat-header" aria-hidden="true"><span className="hh-skeleton-line"/></div>
    <ChatTranscriptSkeleton/><ChatComposerSkeleton/>
  </div>
}

export function ConversationNavigationSkeleton() {
  return <aside className="hh-skeleton hh-navigation-skeleton" aria-busy="true" aria-label="Đang tải danh sách hội thoại">
    <div className="hh-skeleton-brand"><span className="hh-skeleton-dot"/><span className="hh-skeleton-line"/></div>
    <span className="hh-skeleton-line"/><span className="hh-skeleton-line hh-skeleton-line--short"/>
    <div className="hh-skeleton-conversations">{[0, 1, 2, 3, 4].map(id => <span key={id} className="hh-skeleton-line"/>)}</div>
  </aside>
}

/** The static HTML and the first React frame use this exact same layout. */
export function DesktopSkeleton() {
  return <div className="hh-startup-skeleton"><HomeRail/><ConversationNavigationSkeleton/><ChatContainerSkeleton/></div>
}
