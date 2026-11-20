/** Declaration-only contract extracted from menu.public.tsx. Runtime APIs remain in their original owner. */

import type { ModelMenuItem } from "../chat_container/types.contract.js";

import type { ReactNode, RefObject } from "react";

export type ModelMenuProps = {
  searchModels(models: readonly ModelMenuItem[], text: string): ModelMenuItem[];
  models: readonly ModelMenuItem[];
  /** Keep the popup mounted while hidden so opening never waits for catalog data. */
  isOpen?: boolean;
  /** Caller owns catalog readiness; false also distinguishes a loaded empty catalog. */
  loading?: boolean;
  /** Controlled popups yield their first painted frame before materializing choices. */
  deferContent?: boolean;
  reasoningLoading?: boolean;
  selectedModelId?: string;
  onSelect: (model: ModelMenuItem) => void;
  onClose?: () => void;
  maxVisibleModels?: number;
  footerContent?: ReactNode;
  triggerRef?: RefObject<HTMLElement | null>;
  /** Ignore pointer actions anywhere in the owning composer, not only this popup. */
  dismissBoundaryRef?: RefObject<HTMLElement | null>;
  reasoning?: {
    options: readonly {
      label: string;
    }[];
    selectedIndex: number;
    onChange: (index: number) => void;
  };
};
