import { Icon } from "../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- shared rail styling for desktop and first-paint skeleton
import "./home_rail.css"

export type HomeRailProps = {
  embedded?: boolean
  activeView?: "home" | "mcp"
  onOpenHome?: () => void
  onOpenMcp?: () => void
}

/** Caller owns routing. The first-paint skeleton supplies no handlers. */
export function HomeRail({ activeView = "home", onOpenHome, onOpenMcp, embedded = false }: HomeRailProps = {}) {
  const Home = onOpenHome ? "button" : "span"
  const Mcp = onOpenMcp ? "button" : "span"
  const content = <>
    <Home className="hh-app-rail__home" aria-current={activeView === "home" ? "page" : undefined} title="Home"
      type={onOpenHome ? "button" : undefined} onClick={onOpenHome}>
      <Icon name="house" size={20}/>
      <span className="hh-app-rail__sr-only">Home</span>
    </Home>
    <Mcp className="hh-app-rail__mcp" title={onOpenMcp ? "MCP" : "MCP (chưa hoạt động)"}
      aria-current={activeView === "mcp" ? "page" : undefined}
      type={onOpenMcp ? "button" : undefined} onClick={onOpenMcp}>
      <svg width="22" height="22" viewBox="0 0 180 180" fill="none"
        stroke="currentColor" strokeWidth="11.0667" strokeLinecap="round" aria-hidden="true">
        <path d="M23.5996 85.2532L86.2021 22.6507C94.8457 14.0071 108.86 14.0071 117.503 22.6507C126.147 31.2942 126.147 45.3083 117.503 53.9519L70.2254 101.23"/>
        <path d="M70.8789 100.578L117.504 53.952C126.148 45.3083 140.163 45.3083 148.806 53.952L149.132 54.278C157.776 62.9216 157.776 76.9357 149.132 85.5792L92.5139 142.198C89.6327 145.079 89.6327 149.75 92.5139 152.631L104.14 164.257"/>
        <path d="M101.853 38.3013L55.553 84.6011C46.9094 93.2447 46.9094 107.258 55.553 115.902C64.1966 124.546 78.2106 124.546 86.8543 115.902L133.154 69.6025"/>
      </svg>
      <span className="hh-app-rail__sr-only">MCP</span>
    </Mcp>
  </>
  return embedded ? content : <nav className="hh-app-rail" aria-label="Điều hướng ứng dụng">{content}</nav>
}
