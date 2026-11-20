/* Browser-only compatibility adapter for prebundled plain-JS plugin panels.
 * The plugin's build embeds its own vi/en JSON. No global dictionary or Host
 * text rewriting; the plugin explicitly registers language.setLocale(). */
function createStaticPanelLanguage(packs: { vi: Record<string, string>; en: Record<string, string> }) {
  let locale: "vi" | "en" = "vi";
  const roots = new Map<Node, MutationObserver>();
  const lookup = new Map<string | null, string>();
  for (const key of Object.keys(packs.vi)) {
    if (typeof packs.en[key] !== "string") continue;
    lookup.set(packs.vi[key], key);
    lookup.set(packs.en[key], key);
  }
  const translate = (key: string): string => packs[locale][key] ?? packs.vi[key] ?? key;
  const applyNode = (node: Node): void => {
    if (node.nodeType === 3) {
      if (node.parentElement?.closest("pre,code,script,style,textarea,[contenteditable=true],[data-no-i18n]")) return;
      const current = (node as Text).data;
      const key = lookup.get(current);
      if (!key) return;
      const value = translate(key);
      if (current !== value) (node as Text).data = value;
      return;
    }
    if (node.nodeType !== 1) return;
    if ((node as Element).closest("[data-no-i18n]")) return;
    for (const attribute of ["aria-label", "title", "placeholder"]) {
      const value = (node as Element).getAttribute(attribute);
      const key = lookup.get(value);
      if (key && value !== translate(key)) (node as Element).setAttribute(attribute, translate(key));
    }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) applyLeaf(walker.currentNode);
  };
  const applyLeaf = (node: Node): void => {
    if (node.nodeType === 3) {
      if (node.parentElement?.closest("pre,code,script,style,textarea,[contenteditable=true],[data-no-i18n]")) return;
      const key = lookup.get((node as Text).data);
      if (key) (node as Text).data = translate(key);
    } else if (node.nodeType === 1) {
      for (const attr of ["aria-label", "title", "placeholder"]) {
        const current = (node as Element).getAttribute(attr), key = lookup.get(current);
        if (key && current !== translate(key)) (node as Element).setAttribute(attr, translate(key));
      }
    }
  };
  return {
    current: () => locale,
    translate,
    language: { setLocale(value: string) {
      if (value !== "vi" && value !== "en") throw Error("Unsupported plugin locale");
      locale = value;
      for (const root of roots.keys()) applyNode(root);
    }},
    attach(root: Node): () => void {
      applyNode(root);
      if (typeof MutationObserver === "undefined") return () => {};
      const observer = new MutationObserver(records => {
        for (const item of records) {
          if (item.type === "childList") for (const node of item.addedNodes) applyNode(node);
          else if (item.type === "characterData" || item.type === "attributes") applyNode(item.target);
        }
      });
      observer.observe(root, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ["aria-label", "title", "placeholder"] });
      roots.set(root, observer);
      return () => { observer.disconnect(); roots.delete(root); };
    },
  };
}
