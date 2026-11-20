/** Declaration-only contract extracted from navigation.public.tsx. Runtime APIs remain in their original owner. */

import type { ConversationNavigationState } from "./state.contract.js";

import type { ConversationActivityState } from "./activity.public.js";

export type NavigationConversation = {
  kind: "conversation";
  id: string;
  title: string;
  icon?: import("react").ReactNode;
  createdAtLabel?: string;
  running?: boolean;
  /** Opens in a vendor-owned surface, not the primary chat selection. */
  opensOutsidePrimary?: boolean;
};

export type NavigationRepository = {
  kind: "repository";
  path: string;
  name: string;
  /** In display order. Caller owns membership, ordering and activity state. */
  conversations: readonly NavigationConversation[];
};

export type ConversationNavigationItem = NavigationConversation | NavigationRepository;

export type ConversationNavigationRequest = {
  type: "add_repo";
} | {
  type: "new_conversation";
  repositoryPath: string | null;
} | {
  type: "create_conversation";
  repositoryPath: string;
} | {
  type: "rename_conversation";
  conversationId: string;
  title: string;
} | {
  type: "delete_conversation";
  conversationId: string;
} | {
  type: "copy_conversation_title";
  conversationId: string;
} | {
  type: "copy_conversation_database_path";
  conversationId: string;
} | {
  type: "open_conversation_in_sidebar";
  conversationId: string;
} | {
  type: "select_conversation";
  conversationId: string;
  repositoryPath: string | null;
};

export type ConversationNavigationRequestBuffer = {
  push(request: ConversationNavigationRequest): void | Promise<void>;
};

export type ConversationNavigationProps = {
  items: readonly ConversationNavigationItem[];
  state: ConversationNavigationState;
  requestBuffer: ConversationNavigationRequestBuffer;
  activity?: ConversationActivityState;
  onOpenMcp?: () => void;
  onOpenPersonalization?: () => void;
  brandLogoSrc?: string;
  /** Render contents in the navigation frame provided by Desktop Host. */
  embedded?: boolean;
  /** Application capability; unsupported consumers do not show this action. */
  canOpenInSidebar?: boolean;
  initiallyCollapsedRepositories?: readonly string[];
  onCollapsedRepositoriesChange?: (paths: string[]) => void;
};
