import type { ExtensionInfo, ExtensionCatalogEntry } from "./extension_surface.contract.js"
import type { OverviewContribution } from "@hh/desktop-protocol/types"

/** @shared-leaf-reason Original Desktop directory labels and presentation
 * are shared by the catalog, tab directory and Overview. HTTP endpoints and
 * installation authority remain exclusively in the manager. */
const originalOrder=["camera","browser","github","open-file","codex-gateway","antigravity","terminal","native-mcp"]
export function originalCatalogOrder(entries:ExtensionCatalogEntry[]) {
  const index=(id:string)=>{const value=originalOrder.indexOf(id);return value<0?originalOrder.length:value}
  return [...entries].sort((a,b)=>index(a.id)-index(b.id)||a.title.localeCompare(b.title))
}
export function originalOverview(id:string):OverviewContribution|undefined {
  if(id==="github")return {enabled:true,label:"Changes",labels:{vi:"Thay đổi",en:"Changes"},icon:"git",summary:"diff",action:"open-extension",target:id}
  if(id==="open-file")return {enabled:true,label:"Open File",labels:{vi:"Mở file",en:"Open File"},icon:"extension",summary:"text",action:"open-extension",target:id}
  return undefined
}
export function originalIcon(entry:ExtensionInfo):{icon:string;iconUrl?:string} {
  // Every app supplies its actual asset. Git's specific Overview glyph is
  // part of the original Overview contribution, not a substituted app icon.
  return {icon:"extension",iconUrl:entry.icon}
}
export function originalLifecycle(id:string):"retain"|"dispose" {return id==="github"?"retain":"dispose"}
export function originalTabMode(id:string):"independent"|undefined {
  return ["browser","terminal","open-file"].includes(id)?"independent":undefined
}
export type ExtensionTabInfo=ExtensionInfo&{description?:string}
