import { lazy, useEffect } from "react"
import type { ComponentType, LazyExoticComponent } from "react"
import type { ChatContainerOptions } from "./types.contract.js"
import { LoadingRegion } from "./loading_region.js"
import { ChatContainerSkeleton } from "./skeleton.shared_leaf.js"

/** The application composition root owns which independently published Chat
 * Container bundle is loaded. This SDK loading boundary owns only the retained
 * Suspense lifecycle and never imports its sibling Public implementation. */
type ComposedContainerOptions = Omit<ChatContainerOptions, "composerComponent">
export type LoadChatContainer = () => Promise<{ ChatContainer: ComponentType<ComposedContainerOptions> }>
const contentByLoader = new WeakMap<LoadChatContainer, LazyExoticComponent<ComponentType<ComposedContainerOptions>>>()
function contentFor(loadContainer: LoadChatContainer) {
  let content = contentByLoader.get(loadContainer)
  if (!content) {
    content = lazy(() => loadContainer().then(module => ({ default: module.ChatContainer })))
    contentByLoader.set(loadContainer, content)
  }
  return content
}

function Ready({ options, onReady, loadContainer }: {
  options: ComposedContainerOptions; onReady?: () => void; loadContainer: LoadChatContainer
}) {
  useEffect(() => { onReady?.() }, [onReady])
  const Content = contentFor(loadContainer)
  return <Content {...options}/>
}

/** Preserve the original React.lazy and skeleton behavior with a caller-owned
 * stable loader, avoiding an eager dependency on another Public component. */
export function LazyChatContainer({ onReady, onLoadError, loadContainer, ...options }: ComposedContainerOptions & {
  onReady?: () => void; onLoadError?: (cause: unknown) => void;
  loadContainer: LoadChatContainer
}) {
  return <LoadingRegion fallback={<ChatContainerSkeleton showHeader={options.showHeader}/>} onError={onLoadError}>
    <Ready options={options} onReady={onReady} loadContainer={loadContainer}/>
  </LoadingRegion>
}
