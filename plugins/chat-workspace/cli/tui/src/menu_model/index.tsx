/** Public compatibility surface for the standalone model picker. */
/** Public compatibility surface for the standalone model picker. */
export { ModelMenu, type ModelMenuProps } from "./menu.public.js";
// The public model-menu composition forwards the SDK operation directly.
// Keep ./search.ts as the independently importable legacy adapter.
export { searchModels } from "@hh/composer-selection-core";
export type { ModelMenuItem } from "./model-menu.contract.js";
