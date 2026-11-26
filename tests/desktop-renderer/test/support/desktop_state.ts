import { createDesktopUiState } from "../../../../workspace-frontend/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"

/** Provide the same real protocol port that the Desktop composition receives. */
export const createTestDesktopUiState = () => createDesktopUiState({ error, isRenderItem })
