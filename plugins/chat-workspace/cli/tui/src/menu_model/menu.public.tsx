/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import { searchModels } from "@hh/composer-selection-core"
import type { ModelMenuProps } from "./model-menu.contract.js"
import { validateModels } from "./validate_models.js"
import { renderModelMenu } from "./model-menu-view.js"
export type { ModelMenuProps } from "./model-menu.contract.js"

/** Standalone picker. Validate the public input before mounting the view. */
export function ModelMenu(props: ModelMenuProps): JSX.Element {
  validateModels(props.models)
  return renderModelMenu(props, searchModels)
}
