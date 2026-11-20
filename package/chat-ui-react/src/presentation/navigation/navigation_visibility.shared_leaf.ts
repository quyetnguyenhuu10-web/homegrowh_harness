import { createContext, useContext } from "react"

/**
 * @shared-leaf-reason: The split-layout provider and chat-container consumer
 * must share the very same React context instance across separate Host slots.
 * @shared-leaf-alternatives: Duplicating createContext would break provider
 * identity; routing through either Public component creates circular ownership.
 */
/** The existing navigation toggle is the single UI authority for collapsed
 * chrome. React portals carry this state to the Chat header across Host slots. */
export const NavigationVisibilityContext = createContext(true)
export const useNavigationVisible = () => useContext(NavigationVisibilityContext)
