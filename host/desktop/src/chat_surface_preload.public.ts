import { normalize_error } from "@hh/error-contract"
import { installChatSurfacePreload } from "./chat_surface_preload.js"

/** Authenticated, isolated native child preload. This is the actual Electron
 * bundle entry and supplies the original error normalizer synchronously. */
installChatSurfacePreload(normalize_error)
