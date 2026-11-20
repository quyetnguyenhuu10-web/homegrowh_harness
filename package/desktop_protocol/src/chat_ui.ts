import type { ChatUIProps, ChatUIAction } from "./chat_ui.contract.js";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 160;
const point = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10000;
const icon = (value: unknown): value is string => typeof value === "string" && value.length <= 128 * 1024 && /^data:image\/svg\+xml(?:;[^,]{1,48})?,/i.test(value);
export function isChatUIProps(value: unknown): value is ChatUIProps {
  if (!object(value) || !text(value.label) || !text(value.value) || typeof value.expanded !== "boolean"
    || !point(value.x) || !point(value.y) || !icon(value.brandIcon) || !Array.isArray(value.items)
    || value.items.length < 1 || value.items.length > 16) return false;
  const ids = new Set<string>();
  for (const item of value.items) {
    if (!object(item) || !text(item.id) || !text(item.label) || !icon(item.icon) || ids.has(item.id)) return false;
    if (item.closable !== undefined && typeof item.closable !== "boolean") return false;
    if (item.indicator !== undefined) {
      const state = item.indicator;
      if (item.id !== "accounts" || !object(state)
        || state.status !== "loading" && state.status !== "connected"
        || state.initial !== undefined && (typeof state.initial !== "string" || state.initial.length > 4)
        || state.quota !== undefined && (!Array.isArray(state.quota) || state.quota.length > 2
          || state.quota.some((entry: unknown) => !object(entry) || !text(entry.label)
            || typeof entry.remainingPercent !== "number" || !Number.isFinite(entry.remainingPercent)
            || entry.remainingPercent < 0 || entry.remainingPercent > 100))) return false;
    }
    ids.add(item.id);
  }
  return ids.has(value.value);
}
export function isChatUIAction(value: unknown, props: ChatUIProps): value is ChatUIAction {
  return object(value) && (value.action === "toggle"
    || value.action === "select" && props.items.some(item => item.id === value.value)
    || value.action === "account-double-click" && props.items.some(item => item.id === "accounts")
    || value.action === "move" && point(value.x) && point(value.y));
}
