import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { ToolGroupScroll } from
  "../../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import { renderTool } from "../../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"

/** Real Chromium regression for reopening a nested scrollable Tool Group.
 * Hidden overflow surfaces can lose scrollTop; masking the scrolling layer
 * can make Chromium flash while compositing wheel frames. */
export async function verifyToolGroupViewportFrames() {
  const host = document.createElement("div")
  host.className = "hh-chat-container"
  host.style.cssText = "position:fixed;top:22px;left:22px;width:520px;z-index:10000;background:#101010"
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const items = [{ id: "frame-tool", type: "tool" as const, name: "read",
    payload: { filePath: "long.txt" } }]
  const content = <><div data-test-tool-heading="">{renderTool("read", { filePath: "long.txt" })}</div>
    <div data-test-tool-lines="">
      {Array.from({ length: 75 }, (_, index) =>
        <div key={index} style={{ height: 29 }}>Tool output line {index + 1}</div>)}
    </div></>
  const render = (sweepActive: boolean) => <ToolGroupScroll rowId="frame-tool" items={items}
    sweepActive={sweepActive}>{content}</ToolGroupScroll>
  try {
    flushSync(() => root.render(render(false)))
    await paint()
    const node = host.querySelector<HTMLDivElement>(".tool-group__scroll")
    const shell = host.querySelector<HTMLDivElement>(".tool-group__viewport-shell")
    const toggle = host.querySelector<HTMLButtonElement>(".tool-group__statistics")
    if (!node || !shell || !toggle) throw Error("Missing nested scroll or stationary fade shell")
    const number = host.querySelector<HTMLElement>(".tool-group__count")
    const label = host.querySelector<HTMLElement>(".tool-group__stat-name")
    const toolHeading = host.querySelector<HTMLElement>("[data-test-tool-heading] .tool-title")
    const toolIndicator = host.querySelector<HTMLElement>("[data-test-tool-heading] .tool-indicator")
    if (!number || !label || !toolHeading || !toolIndicator)
      throw Error("Missing tool heading or statistic text")
    const countStyle = getComputedStyle(number)
    const labelStyle = getComputedStyle(label)
    if (countStyle.color !== labelStyle.color
      || countStyle.webkitTextFillColor !== labelStyle.webkitTextFillColor
      || getComputedStyle(toolHeading).color !== "rgb(146, 146, 146)"
      || Math.abs(Number(getComputedStyle(toolIndicator).opacity) - .82) > .01)
      throw Error("Tool Group headings/counts were not uniformly subdued: " + JSON.stringify({
        count: countStyle.color, name: labelStyle.color,
        countFill: countStyle.webkitTextFillColor, nameFill: labelStyle.webkitTextFillColor,
        heading: getComputedStyle(toolHeading).color,
        iconOpacity: getComputedStyle(toolIndicator).opacity,
      }))
    flushSync(() => root.render(render(true)))
    await paint()
    if (getComputedStyle(number).webkitTextFillColor !== getComputedStyle(label).webkitTextFillColor)
      throw Error("Active sweep made the statistic count brighter than its label")
    flushSync(() => root.render(render(false)))
    await paint()
    const maximum = node.scrollHeight - node.clientHeight
    if (maximum < 400 || node.clientHeight < 200 || node.clientHeight > 241)
      throw Error("Tool Group frame fixture is not a bounded scroll surface: " +
        JSON.stringify({ maximum, clientHeight: node.clientHeight }))
    const mask = getComputedStyle(node).maskImage
    if (mask !== "none") throw Error("Moving tool content still uses a compositor mask: " + mask)
    if (Math.abs(node.scrollTop - maximum) > 1)
      throw Error("Initial group did not pin to the newest tool output")

    // Start deliberate reading away from the live bottom.
    node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -60 }))
    const retained = Math.floor(maximum / 2)
    node.scrollTop = retained
    node.dispatchEvent(new Event("scroll", { bubbles: true }))
    await paint()
    if (Math.abs(node.scrollTop - retained) > 1) throw Error("Tool Group forcibly followed after reader input")

    toggle.click()
    await paint()
    if (!node.hidden) throw Error("Tool Group did not collapse manually")
    toggle.click()
    const frames: { offset: number; height: number; mask: string }[] = []
    for (let index = 0; index < 6; index++) {
      await paint()
      frames.push({ offset: node.scrollTop, height: node.clientHeight, mask: getComputedStyle(node).maskImage })
    }
    if (node.hidden || frames.some(frame => Math.abs(frame.offset - retained) > 1 ||
      frame.height < 200 || frame.height > 241 || frame.mask !== "none"))
      throw Error("The reopened Tool Group had a frame-to-frame scroll jump: " + JSON.stringify(frames))

    const shellHeight = shell.getBoundingClientRect().height
    let scrollFrames = 0
    for (let index = 0; index < 14; index++) {
      const target = Math.max(0, retained - 22 * (index + 1))
      node.scrollTop = target
      node.dispatchEvent(new Event("scroll", { bubbles: true }))
      await paint()
      const measured = node.scrollTop
      if (Math.abs(measured - target) > 1 || Math.abs(shell.getBoundingClientRect().height - shellHeight) > 1)
        throw Error("Scrolling Tool Group flickered or snapped: " +
          JSON.stringify({ index, target, measured, shellHeight }))
      if (getComputedStyle(node).maskImage !== "none") throw Error("Scrollable mask was reintroduced")
      scrollFrames++
    }
    if (getComputedStyle(shell, "::before").backgroundImage === "none")
      throw Error("Stationary Tool Group edge fade was not rendered")
    return { initialPinned: true, retainedScroll: true, stableReopenFrames: frames.length,
      scrollFrames, compositorMaskRemoved: true, stationaryFade: true,
      subduedTools: true, uniformCounts: true }
  } finally {
    flushSync(() => root.unmount())
    host.remove()
  }
}
