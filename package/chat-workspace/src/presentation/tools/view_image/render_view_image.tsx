import { useState } from "react"
import { Icon } from "../../icons.js"
import type { ViewImagePayload } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet is bundled with this renderer
import "./styles.css"

/** Only display browser-loadable sources. Local filesystem paths and asset IDs need a producer URL. */
function imageSource(payload: ViewImagePayload): string | null {
  const source = typeof payload.src === "string" && payload.src
    ? payload.src : "sourceKind" in payload && payload.sourceKind === "url" ? payload.source : ""
  return /^(?:https?:\/\/|blob:|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(source) ? source : null
}

function ImageView({ payload, status }: { payload: ViewImagePayload; status: "running" | "completed" }) {
  const [expanded, setExpanded] = useState(true)
  const src = imageSource(payload)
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
      <span className="tool-heading__primary"><span className="tool-title">View image</span></span>
      <Icon name="chevron" size={14} className={`view-image-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="view-image-tool__content">
      {src && <img className="view-image-tool__image" src={src}
        alt={payload.alt ?? "Tool image"} loading="lazy" decoding="async"/>}
    </div>}
  </section>
}

/** Presentation only: lifecycle and sweep timing belong to RenderToolRow. */
export function viewImage(payload: ViewImagePayload, status: "running" | "completed" = "completed") {
  return <ImageView payload={payload} status={status}/>
}
