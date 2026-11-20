import { HomeRail } from "../navigation/home_rail.js"
import { ChatContainerSkeleton, ConversationNavigationSkeleton } from "./skeleton.shared_leaf.js"

export { ChatContainerSkeleton, ChatTranscriptSkeleton, ChatComposerSkeleton,
  ConversationNavigationSkeleton } from "./skeleton.shared_leaf.js"

/** The static HTML and the first React frame use this exact same layout. */
export function DesktopSkeleton() {
  return <div className="hh-startup-skeleton"><HomeRail/><ConversationNavigationSkeleton/><ChatContainerSkeleton/></div>
}
