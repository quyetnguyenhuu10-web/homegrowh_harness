/**
 * Public icon-resolution capability for Desktop, Git, Open File and Chat.
 * One private resolver owns the vendored associations and cache; the public
 * entry publishes the exact function without copying that state.
 */
export { resolveVscodeIconsTreeIcon } from "./vscodeIcons.js";
