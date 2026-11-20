// Preview-only: a parent can change typography; production React never imports this.
document.documentElement.dataset.mode = "taste";
// The real Chat Workspace bridge appends its production stylesheet during
// mount. Keep our typography-only layer LAST without changing that bridge.
document.addEventListener("DOMContentLoaded", () => {
  const overrides = document.querySelector('link[href="/typography.css"]');
  if (!overrides) return;
  const order = new MutationObserver(() => {
    const styles = [...document.head.querySelectorAll('link[rel="stylesheet"]')];
    if (styles.at(-1) !== overrides) document.head.append(overrides);
  });
  order.observe(document.head, { childList: true });
  document.head.append(overrides);
});
window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== parent) return;
  if (event.data?.type !== "taste-typography-mode") return;
  if (event.data.mode !== "original" && event.data.mode !== "taste") return;
  document.documentElement.dataset.mode = event.data.mode;
});
