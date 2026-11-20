import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import type { ViewImagePayload } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet is bundled with this renderer
import "./styles.css"

/** Only display browser-loadable image sources from the tool result. */
function imageSource(source: string): string | null {
  return /^(?:https?:\/\/|blob:|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(source) ? source : null
}

function ImageView({ payload, status }: { payload: ViewImagePayload; status: "running" | "completed" }) {
  const [expanded, setExpanded] = useState(true)
  return <section className={`tool-row view-image-tool tone-${status === "running" ? "running" : "neutral"}`}
    data-expanded={expanded}>
    <button type="button" className="tool-header view-image-tool__header"
      aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
      <span className="tool-indicator" data-tool-icon="image">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2"/>
          <circle cx="8.5" cy="8.5" r="1.5"/>
          <path d="m21 15-5-5L5 21"/>
        </svg>
      </span>
      {/* Reuse the shared heading gradient. RenderToolRow owns the running
          animation and its accelerated final pass; no separate timer here. */}
      <span className="tool-heading__primary"><span className="tool-title">{translate("tool.viewImage")}</span></span>
      <Icon name="chevron" size={14} className={`view-image-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="view-image-tool__content">
      <div className="view-image-tool__grid">
        {(payload.images ?? []).map((item, index) => {
          const src = imageSource(item.src)
          const request = payload.requestedImages[index]
          const name = request && ("path" in request ? request.path : request.url)
          return src ? <img key={index} className="view-image-tool__image" src={src}
            alt={name ?? `Image ${index + 1}`} title={name ?? `Image ${index + 1}`}
            loading="lazy" decoding="async"/> : null
        })}
      </div>
    </div>}
  </section>
}

/** Presentation only: lifecycle and sweep timing belong to RenderToolRow. */
export function viewImage(payload: ViewImagePayload, status: "running" | "completed" = "completed") {
  return <ImageView payload={payload} status={status}/>
}
