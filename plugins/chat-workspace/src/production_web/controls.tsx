import { createRoot } from "react-dom/client"
// oxlint-disable-next-line import/no-unassigned-import -- demo label is separate from production styles
import "./controls.css"

/** The production App owns MCP navigation and catalog presentation here too.
 * The preview bridge mocks its backend; never cover it with a second MCP list
 * whose mutations cannot reach the composer's + menu.
 */
function PreviewControls() {
  return <div className="hh-production-preview__label" aria-label="Bản demo với dữ liệu mô phỏng">
    <span className="hh-production-preview__dot"/>BẢN DEMO · DỮ LIỆU MÔ PHỎNG
  </div>
}

const root = document.createElement("div")
root.id = "hh-production-web-controls"
document.body.append(root)
createRoot(root).render(<PreviewControls/>)
