import type { ModelMenuItem } from "./model-menu.contract.js"
import { tuiError } from "../error.shared_leaf.js"

/** Validate catalog identity before the picker begins tracking a selection. */
export function validateModels(models: readonly ModelMenuItem[]): void {
  if (new Set(models.map((item) => item.model_id)).size !== models.length) {
    throw tuiError("create_model_menu", "menu_model requires unique model_id values")
  }
}
