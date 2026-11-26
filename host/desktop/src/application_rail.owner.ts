import { createElement, House } from "lucide"
export type ApplicationView = "home" | "mcp" | "personalization"
const tabs: readonly ApplicationView[] = ["home","mcp","personalization"]
const mcpIcon = '<svg width="20" height="20" viewBox="0 0 180 180" fill="none" stroke="currentColor" stroke-width="11.0667" stroke-linecap="round" aria-hidden="true"><path d="M23.5996 85.2532L86.2021 22.6507C94.8457 14.0071 108.86 14.0071 117.503 22.6507C126.147 31.2942 126.147 45.3083 117.503 53.9519L70.2254 101.23"/><path d="M70.8789 100.578L117.504 53.952C126.148 45.3083 140.163 45.3083 148.806 53.952L149.132 54.278C157.776 62.9216 157.776 76.9357 149.132 85.5792L92.5139 142.198C89.6327 145.079 89.6327 149.75 92.5139 152.631L104.14 164.257"/><path d="M101.853 38.3013L55.553 84.6011C46.9094 93.2447 46.9094 107.258 55.553 115.902C64.1966 124.546 78.2106 124.546 86.8543 115.902L133.154 69.6025"/></svg>'
const personalizationIcon = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h7m4 0h5M4 17h3m4 0h9"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>'
/** Native application selection is a Host operation. This rail never mounts
 * an application component or reaches into a guest document. */
export function installApplicationRail(rail: HTMLElement, select: (view: ApplicationView) => void) {
  const buttons = new Map<ApplicationView, HTMLButtonElement>()
  for (const tab of tabs) {
    const button = document.createElement("button")
    button.className = "hh-app-rail__" + tab; button.type = "button"; button.disabled = true
    if (tab === "home") button.append(createElement(House, { width:20, height:20, "stroke-width":1.8, "aria-hidden":"true" }))
    else button.innerHTML = tab === "mcp" ? mcpIcon : personalizationIcon
    button.addEventListener("click", () => select(tab))
    rail.append(button); buttons.set(tab, button)
  }
  const locale = (language: "vi" | "en") => {
    const labels = language === "vi" ? ["Trang chủ","MCP","Cài đặt"] : ["Home","MCP","Settings"]
    tabs.forEach((tab,i) => { const button=buttons.get(tab)!; button.title=labels[i]!; button.setAttribute("aria-label",labels[i]!) })
    rail.setAttribute("aria-label",language === "vi" ? "Điều hướng ứng dụng" : "Application navigation")
  }
  locale("vi")
  const setView = (view: ApplicationView) => { for (const [tab,button] of buttons) { if (tab === view) button.setAttribute("aria-current","page"); else button.removeAttribute("aria-current") } }
  setView("home")
  return { locale, setView, ready(value: boolean) { for(const button of buttons.values()) button.disabled=!value }, dispose() { for (const button of buttons.values()) button.remove() } }
}
