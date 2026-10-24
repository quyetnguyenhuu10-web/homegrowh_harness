/* ChatGPT DOM compatibility boundary for Homegrowh Web Bridge.
 * Chat On Steroids' chatgpt-dom.js was consulted for the changing page shapes,
 * but this module is independently implemented and only reads rendered DOM.
 * No access to ChatGPT internals, cookies, debugger or third-party processes.
 */
globalThis.HH_CHATGPT_DOM = (() => {
  // The current shell renders user and assistant slots under one exchange.
  // Older versions use dedicated section / message-author nodes instead.
  const ASSISTANT = [
    '[data-message-author-role="assistant"]',
    '[data-content-search-unit-key$=":assistant"]',
    '[data-chatgpt-search-unit-key$=":assistant"]',
    'section[data-turn="assistant"]',
    '[data-testid="conversation-turn-assistant"]',
    '[data-turn-key]:has([data-chatgpt-agent-turn-start])',
  ].join(', ');
  const MARKDOWN = '.markdown, [data-markdown-text-style="assistant-message"]';
  const EXCLUDE = '[data-interrupted], [hidden], [inert], [aria-hidden="true"], ' +
    '[data-message-author-role="user"], [data-content-search-unit-key$=":user"], ' +
    '[data-chatgpt-search-unit-key$=":user"], [data-testid="cot-v5-tool-icon-pile"]';
  const STOP = 'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], ' +
    'button[aria-label="Stop generating"], button[aria-label="Stop answering"], ' +
    'button[aria-label="Stop streaming"], button[aria-label="Stop"]';
  const EDITOR = '#prompt-textarea, [data-testid="prompt-textarea"], ' +
    'form[data-chatgpt-composer] [role="textbox"][contenteditable], ' +
    'form [data-composer-markdown][role="textbox"][contenteditable], ' +
    'div[contenteditable][data-placeholder], textarea[placeholder*="ChatGPT"]';

  function eligible(node) {
    return !!node && !node.closest?.('[hidden], [inert], [aria-hidden="true"]');
  }

  function visibleControl(node) {
    if (!eligible(node)) return false;
    if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
    try {
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      }
    } catch { return false; }
    return true;
  }

  function assistantNodes() {
    // A fallback shell root is never enough to prove an assistant's text:
    // requiring an assistant start marker avoids mistaking the user's message
    // for the answer. Prefer its narrower assistant slot whenever one exists.
    const candidates = [...document.querySelectorAll(ASSISTANT)].filter(eligible);
    if (candidates.length < 32) {
      return candidates.filter(node => !candidates.some(other => other !== node && node.contains?.(other)));
    }
    // On a long chat an every-tick O(n²) containment scan is expensive.
    // Mark candidate ancestors once and retain the most specific message slot.
    const candidateSet = new Set(candidates), ancestors = new Set();
    for (const node of candidates) {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (candidateSet.has(parent)) ancestors.add(parent);
      }
    }
    return candidates.filter(node => !ancestors.has(node));
  }

  function identity(node, index) {
    const attr = name => node.getAttribute?.(name) || node.querySelector?.(`[${name}]`)?.getAttribute(name);
    const explicit = attr('data-message-id') || attr('data-chatgpt-selection-message-id') ||
      attr('data-chatgpt-search-message-ids')?.trim().split(/\s+/)[0];
    if (explicit) return `message:${explicit}`;
    const slot = node.getAttribute?.('data-content-search-unit-key') ||
      node.getAttribute?.('data-chatgpt-search-unit-key');
    if (slot) return `slot:${slot}`;
    const key = node.getAttribute?.('data-turn-key') || node.closest?.('[data-turn-key]')?.getAttribute('data-turn-key') ||
      node.getAttribute?.('data-turn-id') || node.closest?.('[data-turn-id]')?.getAttribute('data-turn-id');
    if (key) return `turn:${key}:assistant`;
    return `assistant-pos-${index}`;
  }

  // A displayed Markdown paragraph is not its source: innerText loses headings,
  // emphasis, link destinations and code fences. Reconstruct common *semantic*
  // Markdown from its rendered elements. This is not a claim of byte-identical
  // access to ChatGPT's private token stream. Unknown widgets fall back to text.
  function renderedMarkdown(root) {
    function children(node) {
      return [...(node.childNodes ?? [])].map(part).join('');
    }
    function part(node) {
      if (node.nodeType === 3) return node.nodeValue ?? '';
      if (node.nodeType !== 1) return '';
      const tag = (node.tagName || '').toLowerCase();
      if (['script', 'style', 'svg', 'button'].includes(tag) || !eligible(node)) return '';
      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n\n---\n\n';
      if (!node.childNodes?.length) return node.innerText ?? node.textContent ?? '';
      const value = children(node);
      if (/^h[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${value.trim()}\n\n`;
      if (tag === 'p') return `${value.trim()}\n\n`;
      if (tag === 'strong' || tag === 'b') return `**${value}**`;
      if (tag === 'em' || tag === 'i') return `*${value}*`;
      if (tag === 's' || tag === 'del' || tag === 'strike') return `~~${value}~~`;
      if (tag === 'code' && node.parentElement?.tagName?.toLowerCase() !== 'pre') {
        const ticks = '`'.repeat(Math.max(1, ...[...(value.matchAll(/`+/g))].map(m => m[0].length + 1)));
        return `${ticks}${value}${ticks}`;
      }
      if (tag === 'pre') {
        const code = node.querySelector?.('code') ?? node;
        const raw = code.textContent ?? '';
        const cls = code.getAttribute?.('class') || '';
        const language = /(?:^|\s)language-([\w+-]+)/.exec(cls)?.[1] ?? '';
        const longest = Math.max(0, ...[...(raw.matchAll(/`+/g))].map(m => m[0].length));
        const fence = '`'.repeat(Math.max(3, longest + 1));
        return `\n\n${fence}${language}\n${raw.replace(/\n+$/, '')}\n${fence}\n\n`;
      }
      if (tag === 'a') {
        const href = node.getAttribute?.('href') ?? '';
        return /^(?:https?:|mailto:)/i.test(href) ? `[${value}](${href.replace(/\)/g, '%29')})` : value;
      }
      if (tag === 'blockquote') return `\n\n${value.trim().split('\n').map(line => `> ${line}`).join('\n')}\n\n`;
      if (tag === 'ul' || tag === 'ol') {
        let count = Number(node.getAttribute?.('start')) || 1;
        const rows = [...(node.children ?? [])].filter(item => item.tagName?.toLowerCase() === 'li');
        return `\n${rows.map(item => `${tag === 'ul' ? '- ' : `${count++}. `}${children(item).trim()}`).join('\n')}\n\n`;
      }
      if (tag === 'li') return value;
      // For ordinary layouts, retain the DOM's own visible line break instead
      // of flattening every adjacent descendant into one word.
      if (tag === 'div' && node !== root) return `${value}\n`;
      return value;
    }
    if (!root?.childNodes?.length) return (root?.innerText ?? root?.textContent ?? '').trim();
    return children(root).replace(/\n{3,}/g, '\n\n').trim();
  }

  function authoredText(node) {
    // Never treat the whole exchange as answer text: new shell exchanges also
    // contain a user slot and tool/status controls.
    const blocks = [...node.querySelectorAll(MARKDOWN)].filter(block => {
      if (block.closest(EXCLUDE)) return false;
      if (block.parentElement?.closest?.(MARKDOWN) && node.contains(block.parentElement.closest(MARKDOWN))) return false;
      return true;
    });
    if (!blocks.length) return '';
    return blocks.map(block => renderedMarkdown(block))
      .filter(Boolean).join('\n\n');
  }

  function assistantIds() {
    try { return assistantNodes().map((node, index) => identity(node, index)); }
    catch { return []; }
  }

  function assistants(excludeIds = null) {
    try {
      return assistantNodes().map((node, index) => ({ node, id: identity(node, index) }))
        .filter(item => !excludeIds?.has(item.id))
        .map(item => ({ id: item.id, text: authoredText(item.node) }))
        .filter(item => item.text);
    } catch { return []; } // An incompatible ChatGPT UI cannot become a fake assistant reply.
  }

  function composer() {
    try {
      const candidates = [...document.querySelectorAll(EDITOR)]
        .filter(node => visibleControl(node) && (node.matches?.('textarea') || node.isContentEditable ||
          ['true', 'plaintext-only'].includes(node.getAttribute?.('contenteditable'))));
      return candidates.length === 1 ? candidates[0] : null;
    } catch { return null; }
  }

  function hasStop() {
    try { return [...document.querySelectorAll(STOP)].some(visibleControl); }
    catch { return false; }
  }
  function hasTerminalControls(expectedMessageId = null) {
    try {
      const nodes = assistantNodes();
      const last = nodes.at(-1);
      if (!last || !authoredText(last) ||
          (expectedMessageId !== null && identity(last, nodes.length - 1) !== expectedMessageId)) return false;
      // Only controls scoped to an assistant turn count, never global buttons.
      const turn = last.closest?.('[data-turn-key], [data-turn-id], section[data-testid^="conversation-turn"]') || last;
      return !!turn.querySelector?.('[data-testid="copy-turn-action-button"], ' +
        '[data-testid="copy-turn-button"], [data-testid="assistant-message-reaction"], ' +
        'button[aria-label="Copy response"], button[aria-label="Copy message"]');
    } catch { return false; }
  }
  return Object.freeze({ assistants, assistantIds, composer, hasStop, hasTerminalControls });
})();
