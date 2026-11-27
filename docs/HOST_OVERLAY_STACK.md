# Host-owned Overlay Stack

## Purpose

Homegrowh Harness Desktop reuses the logical overlay stack pattern from `D:\md_ai\src\renderer\infrastructure\overlays\uiOverlayStack.ts`: one renderer-level manager, registrations by ID and priority layer, same-group supersession, topmost Escape, and explicit `activate/deactivate/destroy`.

**Host owns the manager and every Host-issued surface.** No plugin imports the stack, owns its global keyboard listener, controls layer priority, or needs a new plugin API to use Host panels. Existing plugin views remain mounted inside their Host-created outlets; the stack manages Host chrome only.

## Source ownership and lifecycle

- `host/renderer/src/host_overlay_stack.contract.ts`: declaration-only stack/handle/registration types.
- `host/renderer/src/host_overlay_stack.owner.ts`: pure independent stack owner, one capture-phase keydown listener per Host renderer. Layer priority is a Host policy, not an extension manifest attribute.
- `host/desktop/src/desktop_preload.public.ts`: creates/destroys the one stack when the Host shell is created/disposed. Registers the Right Panel, supplies its existing close intent, and injects the same manager into Host Overview and Extension chrome.
- `host/renderer/src/overview_panel.owner.ts`: registers Overview popup, keeping its existing DOM box, compositor transitions, chat reading-width reservation and focus return.
- `host/renderer/src/extension_workspace.owner.ts`: registers the Extension Store “…” menu as a child of Right Panel; visibility and `aria-expanded` are synchronized with the handle.
- `host/renderer/src/extension_tabs.owner.ts`: registers the Host tab search-history dropdown as a child of Right Panel; preserving its current search, history persistence, selection and tab-key identities.

Current Host layers: Right Panel 30, Overview 60, catalog menu 70, tab search history 80. Menus share `host:right-panel-menu`, so opening one supersedes the other and calls its normal close path. The parent Right Panel deactivates its children when collapsed, without disposing any keyed tab or mounted plugin. The right panel itself is a dock, not a modal; Escape in embedded plugin editors, unrelated chat composer, or other panels is left to those controls. Already `defaultPrevented` keyboard events are not intercepted.

A Host-issued popup should register through the `HostOverlayStack` port supplied by `desktop_preload.public.ts`, activate only when shown, deactivate when hidden, and destroy its handle on owner disposal. If it belongs to a panel, register with `parentId` to ensure child dismissal on panel collapse. `onDismiss` must call the surface's existing close/visibility function rather than creating an independent lifecycle policy.

## Verified behavior

- Escape dismisses the highest active layer; equal-layer ties use latest activation, only one dismissal per key.
- Same-group activation closes other active group members first.
- A child cannot activate under an inactive parent; collapse dismisses child menus before the parent is gone.
- Handles cannot reactivate after owner destruction, and a stale handle cannot delete a new registration with the same ID.
- Right Panel close through the Host also sends the **existing** `hh:host-right-panel-toggle` close intent so Chat Workspace reconciles its secondary UI state without a plugin import in the overlay owner.
- Overview open/collapse and restoration do not remount the popup or alter the content layout transitions.
- Tab close/unmount still belongs to the existing Tab owner; dismissing a popup/right dock never calls the extension close operation.

## Render isolation (a separate responsibility from the overlay stack)

The md_ai pattern also isolates paint/layout on appropriate surface boxes using CSS `contain` and `isolation`. **Overlay registration alone cannot prevent React re-rendering**. Two independent protections are therefore required:

1. **Ownership and reconciliation:** Chat Workspace has its own React root, while Host right-panel tabs, catalog and Overview are separate DOM owners with independent updates. A Host catalog refresh must not replace a Chat message/composer node, and a Host Overview summary refresh must not rebuild the tab list. Plugin views keep their own renderer/state and lifecycle; Host never renders their subtree. The render-boundary test asserts sibling DOM identity and an unchanged draft during catalog refresh.
2. **Browser invalidation:** `host/renderer/src/host_panel_render_isolation.css` is loaded **after** the original Host styles by `desktop_preload.public.ts`. It applies `contain: size layout style paint` only to Host-owned, explicitly sized tab header/catalog/home; `contain: layout style paint` to the intrinsically sized Overview and Host dropdowns; and **style-only** containment on the outer dock. It intentionally does not apply layout/paint/size containment to `.host-contributed-view` or `.hh-owner-page`, because an opaque plugin may rely on viewport-anchored fixed descendants. Containment protects paint/layout scope; it does not suppress JavaScript state updates.

Existing deliberate cross-panel geometry changes remain: resizing/opening the dock changes available workspace width, and opening Overview alone reserves reading width. Those are intentional Host layout behaviors, not unwanted re-render cascades.

## Tests

`bun test host/desktop/test/host-overlay-stack.test.ts host/desktop/test/host-overlay-integration.test.ts host/desktop/test/host-panel-render-isolation.test.ts` covers overlay priorities and behavior as well as sibling render identity. `node host/desktop/test/host-panel-render-isolation.browser.cjs` uses real Chromium to verify computed containment, intrinsic Overview height, fixed-size catalog geometry, stable chat geometry while catalog content changes, and no new containment on plugin outlets. Host typecheck, JS build, existing tab tests, Chromium Overview and root `verify:quick` provide additional regression coverage.

The current architecture checker is not globally green because of pre-existing unrelated include/import findings. This overlay work adds no Host include/import boundary finding.
