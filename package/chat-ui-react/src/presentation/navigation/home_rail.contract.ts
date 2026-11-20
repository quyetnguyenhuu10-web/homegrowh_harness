/** Declaration-only contract extracted from home_rail.tsx. Runtime APIs remain in their original owner. */

export type HomeRailProps = {
  embedded?: boolean;
  activeView?: "home" | "mcp" | "personalization";
  onOpenHome?: () => void;
  onOpenMcp?: () => void;
  onOpenPersonalization?: () => void;
};
