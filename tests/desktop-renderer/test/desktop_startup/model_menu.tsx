import { selectionCore } from '../../../../workspace-frontend/src/ui/presentation.public.js'
import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../support/composed_chat_container.js"
import { createChatRenderBuffer, createChatContextUsageBuffer } from "../../../../workspace-frontend/src/ui/presentation.public.js"
import type { ChatContainerMenuData } from "../../../../package/chat-ui-react/src/presentation/chat_container/types.js"

// This caller alone supplies the catalog and decides when it is ready.
function Caller() {
  const [models, setModels] = useState<ChatContainerMenuData["models"]>([])
  const [loading, setLoading] = useState(true)
  const renderBuffer = useMemo(() => createChatRenderBuffer(), [])
  const contextUsageBuffer = useMemo(() => createChatContextUsageBuffer({ used: null, limit: 8192 }), [])
  const inputBuffer = useMemo(() => ({ push() {} }), [])
  useEffect(() => { document.documentElement.dataset.fixtureReady = "true" }, [])
  return <>
    <div hidden>
      <button data-fixture="catalog" onClick={() => {
        setModels(Array.from({ length: 1200 }, (_, i) => ({ model_id: `model-${i}`, name: `Model ${i}`,
          provider: "Fixture", context_limit: 8192, reasoning_efforts: ["low", "medium", "high"] })))
        setLoading(false)
      }}>Deliver catalog</button>
      <button data-fixture="pending" onClick={() => setLoading(true)}>Catalog pending</button>
      <button data-fixture="ready" onClick={() => setLoading(false)}>Catalog ready</button>
      <button data-fixture="empty" onClick={() => { setModels([]); setLoading(false) }}>Empty catalog ready</button>
    </div>
    <ChatContainer selectionCore={selectionCore} renderBuffer={renderBuffer} inputBuffer={inputBuffer} modelCatalogLoading={loading}
      menuData={{ models, activeModelId: "model-0", contextUsageBuffer }}/>
  </>
}

const root = document.getElementById("root")
if (!root) throw Error("Missing model-menu fixture root")
createRoot(root).render(<Caller/>)
