import { ToolFrame } from "../presentation.shared_leaf.js"
import type {
  ComputerActionToolName, ComputerScreenshotPayload,
} from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- scoped Computer Use CSS is bundled by Bun
import "./styles.css"

type ComputerToolName = ComputerActionToolName
  | "ComputerRegisterSession" | "ComputerCancelSession"
  | "ComputerScanWindows" | "ComputerScreenshotWindow"
  | "ComputerGetWindow" | "ComputerListElements"

const actions: Record<string, string> = {
  Move: "Move",
  LeftClick: "Left Click",
  RightClick: "Right Click",
  DoubleClick: "Double Click",
  Scroll: "Scroll",
  TypeText: "Type Text",
  PressKey: "Press Key",
  Drag: "Drag",
}

function label(name: ComputerToolName): string {
  switch (name) {
    case "ComputerRegisterSession": return "Registered computer use"
    case "ComputerCancelSession": return "Ended computer use session"
    case "ComputerScanWindows": return "Listed active windows"
    case "ComputerScreenshotWindow": return "Observe computer"
    case "ComputerGetWindow": return "Inspected window"
    case "ComputerListElements": return "Listed UI elements"
    default: {
      // A Point and its Element counterpart intentionally have one UI label.
      const action = name.replace(/^Computer/, "").replace(/(Point|Element)$/, "")
      return `Using computer with ${actions[action] ?? action}`
    }
  }
}

function imageSource(image: ComputerScreenshotPayload["image"]): string | null {
  if (image?.mime !== "image/png" || !image.src) return null
  if (/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(image.src)) return image.src
  if (/^\.\/[a-z0-9_./-]+\.png$/i.test(image.src) && !image.src.includes("../")) return image.src
  try {
    const url = new URL(image.src)
    if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "blob:") return image.src
  } catch {
    // The UI never interprets a filesystem path as a screenshot URL.
  }
  return null
}

/** Pure presentation: the cursor artwork comes from the actual Bibata .cur. */
export function computerUseTool(name: ComputerToolName, screenshot?: ComputerScreenshotPayload) {
  const cursor = <span className="computer-use-cursor" aria-hidden="true"/>
  if (name === "ComputerScreenshotWindow") {
    const image = screenshot?.image ?? null
    const src = imageSource(image)
    const eye = <span className="computer-use-eye" aria-hidden="true"/>
    return <ToolFrame title={label(name)} icon={eye} collapsible>
      <div className="computer-use-observation">
        {src && image
          ? <img src={src} alt={`Computer screenshot of window ${screenshot?.window ?? ""}`}
            width={image.width} height={image.height}/>
          : <span>Screenshot image unavailable</span>}
      </div>
    </ToolFrame>
  }
  return <ToolFrame title={label(name)} icon={cursor}/>
}
