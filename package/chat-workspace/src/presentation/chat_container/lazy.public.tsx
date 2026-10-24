import { lazy, useEffect } from "react"
import type { HHError } from "@hh/error-contract"
import type { ChatContainerOptions } from "./types.js"
import { LoadingRegion } from "./loading_region.js"
import { ChatContainerSkeleton } from "./skeleton.public.js"

const Content = lazy(() => import("./container.public.js").then(module => ({ default: module.ChatContainer })))

function Ready({ options, onReady }: { options: ChatContainerOptions; onReady?: () => void }) {
  useEffect(() => { onReady?.() }, [onReady])
  return <Content {...options}/>
}

/** Load the existing ChatContainer on demand without giving it domain ownership. */
export function LazyChatContainer({ onReady, onLoadError, ...options }: ChatContainerOptions & {
  onReady?: () => void; onLoadError?: (error: HHError) => void
}) {
  return <LoadingRegion fallback={<ChatContainerSkeleton/>} onError={onLoadError}>
    <Ready options={options} onReady={onReady}/>
  </LoadingRegion>
}
