import { parse } from "smol-toml"
import type { ExtensionSurfaceKind } from "../../renderer/src/extension_surface.contract.js"

const record = (value:unknown):value is Record<string,unknown> =>
  value!==null&&typeof value==="object"&&!Array.isArray(value)
const mode = (value:unknown):value is ExtensionSurfaceKind =>
  value==="webview"||value==="webcontentsview"

/** Desktop configuration is authoritative for native embedding. The
 * extension manager and extension documents never choose Electron modes. */
export function parseExtensionEmbedding(source:string):{
  kindOf(id:string):ExtensionSurfaceKind
} {
  if(source.length>32768)throw Error("Extension embedding configuration exceeds limit")
  const config:unknown=parse(source)
  if(!record(config)||Object.keys(config).some(key=>key!=="default"&&key!=="extensions")||!mode(config.default))
    throw Error("Invalid extension embedding default")
  const fallback=config.default
  const overrides=new Map<string,ExtensionSurfaceKind>()
  if(config.extensions!==undefined){
    if(!record(config.extensions))throw Error("Invalid extension embedding overrides")
    for(const [id,kind] of Object.entries(config.extensions)){
      if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id)||!mode(kind))throw Error("Invalid extension embedding override: "+id)
      overrides.set(id,kind)
    }
  }
  return {kindOf:id=>overrides.get(id)??fallback}
}
