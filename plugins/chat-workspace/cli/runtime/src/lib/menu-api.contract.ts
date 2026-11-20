/** Declaration-only contract extracted from menu-api.ts. Runtime APIs remain in their original owner. */

export type MenuTarget = "access" | "model" | "cancel";

export type MenuOption = {
  id: string;
  command: string;
  target: MenuTarget;
  description: string;
};

export type MenuApi = {
  listMenu(): Promise<MenuOption[]>;
  setErrorHandler(handler: (error: unknown) => void): void;
};
