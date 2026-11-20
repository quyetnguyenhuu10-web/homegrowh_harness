import { ToolFrame } from "../presentation.shared_leaf.js"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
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
  Move: "tool.computer.move",
  LeftClick: "tool.computer.leftClick",
  RightClick: "tool.computer.rightClick",
  DoubleClick: "tool.computer.doubleClick",
  Scroll: "tool.computer.scroll",
  TypeText: "tool.computer.type",
  PressKey: "tool.computer.press",
  Drag: "tool.computer.drag",
}

function label(name: ComputerToolName): string {
  switch (name) {
    case "ComputerRegisterSession": return translate("tool.computer.register")
    case "ComputerCancelSession": return translate("tool.computer.cancel")
    case "ComputerScanWindows": return translate("tool.computer.windows")
    case "ComputerScreenshotWindow": return translate("tool.computer.observe")
    case "ComputerGetWindow": return translate("tool.computer.window")
    case "ComputerListElements": return translate("tool.computer.elements")
    default: {
      // A Point and its Element counterpart intentionally have one UI label.
      const action = name.replace(/^Computer/, "").replace(/(Point|Element)$/, "")
      const key = actions[action] as Parameters<typeof translate>[0] | undefined
      return translate("tool.computer.withAction", { action: key ? translate(key) : action })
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
    return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={label(name)} icon={eye} collapsible>
      <div className="computer-use-observation">
        {src && image
          ? <img src={src} alt={`Computer screenshot of window ${screenshot?.window ?? ""}`}
            width={image.width} height={image.height}/>
          : <span>{translate("tool.computer.noScreenshot")}</span>}
      </div>
    </ToolFrame>
  }
  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={label(name)} icon={cursor}/>
}
