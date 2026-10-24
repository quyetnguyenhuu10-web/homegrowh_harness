/* Read-only native turn terminal probe. Runs in the ChatGPT MAIN world.
 * Only the publicly rendered assistant turn's completion flag is returned;
 * never export React objects, credentials, tool arguments or private content.
 * A DOM copy/reaction button or the disappearance of Stop is NOT a final.
 */
(() => {
  // A Chrome extension reload need not reload the document's MAIN world.
  // Retire the previous handler before installing the new one so obsolete
  // probes cannot race the new extension and forge an earlier terminal result.
  const previous = globalThis.__hhNativeTerminalReader;
  try { previous?.stop?.(); } catch { /* already torn down */ }
  const REQUEST = 'homegrowh-native-terminal-request-v1';
  const RESPONSE = 'homegrowh-native-terminal-result-v1';
  const SNAPSHOT_REQUEST = 'homegrowh-native-public-messages-request-v1';
  const SNAPSHOT_RESPONSE = 'homegrowh-native-public-messages-result-v1';
  const MAX_DEPTH = 64;
  const MAX_ROOT_DEPTH = 2048;
  const MAX_CANDIDATES = 6;
  const TURN_SELECTORS = [
    '[data-app-shell-main-surface] [data-thread-find-target="conversation"] [data-turn-key]',
    '[data-turn-key]',
    'section[data-testid^="conversation-turn"]',
    '[data-chatgpt-search-unit-key]',
  ].join(', ');

  function onInactivePage(node) {
    // ChatGPT can retain the previous conversation's React tree mounted under
    // a hidden page surface while navigating between chats. That old tree may
    // contain a genuinely completed final, but it must not settle this turn.
    for (let page = node?.closest?.('[data-app-shell-page-surface]'); page;
      page = page.parentElement?.closest?.('[data-app-shell-page-surface]')) {
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(page);
        if (style.display === 'none' || style.visibility === 'hidden') return true;
      }
      if (page.hidden || page.getAttribute?.('aria-hidden') === 'true') return true;
    }
    return false;
  }

  function fiberOf(node) {
    if (!node) return null;
    for (const key of Object.keys(node)) {
      if (!key.startsWith('__reactFiber$')) continue;
      // DOM fibers may point to React's previous render. Do not trust an old
      // completed branch during a new tool round. Follow the committed root's
      // selected child path, fail closed if it cannot be proven.
      const initial = node[key], path = [], seen = new Set();
      let at = initial, root = null, paired = false;
      while (at && path.length < MAX_ROOT_DEPTH) {
        if (seen.has(at)) return null;
        seen.add(at);
        paired ||= !!at.alternate;
        if (at.tag === 3) { root = at.stateNode; break; }
        path.push(at); at = at.return;
      }
      if (!root) return !paired && !at ? initial : null;
      const committed = root.current;
      if (!committed || (committed !== at && committed !== at.alternate)) return null;
      let selected = committed, parentView = null, budget = 4096;
      for (let index = path.length - 1; index >= 0; index--) {
        const wanted = path[index];
        let match = null;
        for (let child = selected.child; child; child = child.sibling) {
          if (--budget < 0) return null;
          if (child === wanted || child === wanted.alternate) {
            if (match) return null;
            match = child;
          }
        }
        if (!match || root.current !== committed) return null;
        parentView = { memoizedProps: match.memoizedProps, return: parentView };
        selected = match;
      }
      return parentView;
    }
    return null;
  }

  function turnOf(node) {
    const fiber = fiberOf(node);
    if (!fiber) return null;
    let current = fiber;
    for (let depth = 0; current && depth < MAX_DEPTH; depth++, current = current.return) {
      const props = current.memoizedProps;
      const entry = props?.entry;
      if (entry?.turn && (Array.isArray(entry.turn.items) || Array.isArray(entry.turn.messages))) {
        const turnKey = node.getAttribute?.('data-turn-key');
        // The new shell's data-turn-key may be a presentation ordinal, not
        // the model entry ID. Only data-content-search-turn-key is an exact
        // model/DOM join; finalMessageId + observed slot is checked separately.
        const modelKey = node.querySelector?.('[data-content-search-turn-key]')
          ?.getAttribute?.('data-content-search-turn-key');
        if (modelKey && entry.id && modelKey !== entry.id) continue;
        return { turn: entry.turn, key: turnKey || entry.id || null };
      }
      if (props?.turn && (Array.isArray(props.turn.items) || Array.isArray(props.turn.messages))) {
        const host = node.closest?.('[data-turn-key]');
        return { turn: props.turn, key: host?.getAttribute('data-turn-key') || null };
      }
    }
    return null;
  }

  function matchesObservedId(node, key, messageId, observedId, itemIndex) {
    if (observedId === `message:${messageId}`) return true;
    if (observedId === `turn:${key}:assistant` && !!key) return true;
    if (!observedId.startsWith('slot:')) return false;
    const slotKey = observedId.slice(5);
    // Shell slots encode their item ordinal. A nested commentary has to match
    // its own slot, not the final message rendered in this same parent turn.
    const ordinalKey = itemIndex === null ? null : `${key}:${itemIndex}:assistant`;
    if (ordinalKey && slotKey === ordinalKey) return true;
    return [...node.querySelectorAll('[data-content-search-unit-key$=":assistant"], ' +
      '[data-chatgpt-search-unit-key$=":assistant"]')].some(slot =>
      slot.getAttribute('data-content-search-unit-key') === slotKey ||
      slot.getAttribute('data-chatgpt-search-unit-key') === slotKey);
  }

  function inspect(observedId) {
    // Restrict to mounted, latest exchange(s). Older completed turns cannot
    // authorize completion of the new in-flight request.
    const nodes = [...document.querySelectorAll(TURN_SELECTORS)].filter(node => !onInactivePage(node));
    const seen = new Set();
    for (const node of nodes.reverse()) {
      const owner = node.closest?.('[data-turn-key]') || node;
      if (seen.has(owner)) continue;
      seen.add(owner);
      if (seen.size > MAX_CANDIDATES) break;
      const native = turnOf(owner) || turnOf(node);
      if (!native) continue;
      const items = native.turn.items;
      if (items.length > 500) return { terminal: false, available: true };
      const candidates = [];
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (item?.type === 'assistant-message') candidates.push({ item, index });
        if (item?.type === 'chatgpt-reasoning-group' && Array.isArray(item.items)) {
          for (const nested of item.items) {
            if (nested?.type === 'assistant-message') candidates.push({ item: nested, index: null });
          }
        }
      }
      // The newest matching author-owned item wins. An earlier finished
      // commentary in the same turn must not make a later draft immutable.
      const sourceOrder = shellMessages(native.turn);
      for (const { item, index } of candidates.reverse()) {
        const id = typeof item?.messageId === 'string' ? item.messageId :
          typeof item?.latestMessageId === 'string' ? item.latestMessageId : '';
        if (!id || !matchesObservedId(owner, native.key, id, observedId, index)) continue;
        const completed = item.completed === true ||
          sourceOrder?.some(row => row.id === id &&
            row.channel === 'commentary' && row.status === 'finished_successfully') === true;
        return { completed, terminal: item.phase === 'final_answer' &&
            native.turn.status === 'complete' && completed,
          available: true };
      }
    }
    return { terminal: false, available: false };
  }

  // The DIL fallback Markdown decoding strategy adapts Chat On Steroids'
  // MIT-licensed fiber.js (c) 2026 Chat On Steroids contributors.
  // The license notice is in plugins/chatgpt-web/THIRD_PARTY_NOTICES.md.
  // GPT-6's typed turn shell keeps the authored text on assistant-message
  // items, sometimes inside reasoning groups. DIL replies put their Markdown
  // on an exact same-message content reference instead of item.content.
  // Inspired by CoS fiber.js shellItemText; do not read unrelated references.
  const ONLY_REFS = /^\s*(?:::chatgpt-content-reference\{[^}\n]*\}\s*)+$/;
  function unescapeFallback(markdown) {
    const lines = markdown.split('\n'), out = [];
    let fence = null;
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length &&
            !line.slice(line.indexOf(marker) + marker.length).trim()) fence = null;
        out.push(line); continue;
      }
      if (marker && !(marker[0] === '`' && line.slice(line.indexOf(marker) + marker.length).includes('`'))) {
        fence = marker; out.push(line); continue;
      }
      if (line.trim() === '\\[') {
        let close = -1;
        for (let at = i + 1; at < lines.length && at <= i + 400; at++)
          if (lines[at].trim() === '\\]') { close = at; break; }
        if (close > i) { for (; i <= close; i++) out.push(lines[i]); i--; continue; }
      }
      let text = '';
      for (let at = 0; at < line.length;) {
        const char = line[at];
        if (char === '\\' && line[at + 1] === '(') {
          const close = line.indexOf('\\)', at + 2);
          if (close >= 0) { text += line.slice(at, close + 2); at = close + 2; continue; }
        }
        if (char === '\\' && /[!-\/:-@[-`{-~]/.test(line[at + 1] || '')) {
          text += line[at + 1]; at += 2; continue;
        }
        if (char === '&') {
          const entity = /^&(amp|lt|gt|quot|apos|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/.exec(line.slice(at));
          if (entity) {
            const name = entity[1];
            const code = name[0] === '#' ? (name[1]?.toLowerCase() === 'x'
              ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)) : null;
            const value = code === null ? entities[name] :
              code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
                ? String.fromCodePoint(code) : null;
            if (value != null) { text += value; at += entity[0].length; continue; }
          }
        }
        if (char === '`') {
          const ticks = /^`+/.exec(line.slice(at))[0];
          const close = new RegExp(`(?<!\`)${ticks}(?!\`)`).exec(line.slice(at + ticks.length));
          if (close) {
            const end = at + ticks.length + close.index + ticks.length;
            text += line.slice(at, end); at = end; continue;
          }
          text += ticks; at += ticks.length; continue;
        }
        text += char; at++;
      }
      out.push(text);
    }
    return out.join('\n');
  }
  function shellItemText(item) {
    const content = typeof item?.content === 'string' ? item.content : '';
    if (!ONLY_REFS.test(content)) return content;
    const matches = (Array.isArray(item.contentReferences) ? item.contentReferences : []).filter(ref =>
      ref?.type === 'dil' && ref.source_message_id === item.messageId &&
      typeof ref.model_dil_v2?.fallbackMarkdown === 'string' &&
      ref.model_dil_v2.fallbackMarkdown.trim());
    return matches.length === 1 ? unescapeFallback(matches[0].model_dil_v2.fallbackMarkdown) : '';
  }
  function shellMessages(turn) {
    if (!Array.isArray(turn?.items) || turn.items.length > 500) return null;
    const out = [], seen = new Set();
    const top = new Set(turn.items.filter(x => x?.type === 'assistant-message').map(x => x.messageId));
    // CoS' shellTurnSource walks the *source-order* turn.items / nested
    // reasoning-group items, retaining MCP call steps between public prose.
    // A successor tool invocation is a causal boundary: the preceding public
    // message can no longer be the model's active draft even if its UI
    // completed flag remains stale/in_progress. Never use time or Stop to
    // force a message complete, and never infer end_turn from a tool call.
    let pendingProse = [];
    const sealBeforeTool = () => {
      for (const row of pendingProse)
        if (row.channel === 'commentary') row.status = 'finished_successfully';
      pendingProse = [];
    };
    for (const item of turn.items) {
      if (item?.type === 'assistant-message') {
        if (typeof item.messageId !== 'string' || seen.has(item.messageId)) continue;
        seen.add(item.messageId);
        const isFinal = item.phase === 'final_answer';
        const completed = item.completed === true && (!isFinal || turn.status === 'complete');
        const text = shellItemText(item);
        // A shell lacking its public authored payload cannot be a canonical
        // Markdown source. Fall back to the exact rendered DOM/native-status
        // join rather than suppressing otherwise readable interim messages.
        if (!text) return null;
        const row = { id: item.messageId, author: { role: 'assistant' }, channel: isFinal ? 'final' : 'commentary',
          content: { content_type: 'text', parts: [text] },
          status: completed ? 'finished_successfully' : 'in_progress',
          end_turn: completed && isFinal };
        out.push(row);
        pendingProse.push(row);
      } else if (item?.type === 'chatgpt-reasoning-group' && Array.isArray(item.items)) {
        for (const nested of item.items) {
          if (nested?.type === 'mcp-tool-call' ||
              (nested?.type === 'dynamic-tool-call' && nested.tool === 'exec')) {
            sealBeforeTool();
            continue;
          }
          // A nested final_answer phase is still commentary. Only a TOP-LEVEL
          // final_answer can actually end ChatGPT's whole turn.
          if (nested?.type !== 'assistant-message' || typeof nested.messageId !== 'string' ||
              top.has(nested.messageId) || seen.has(nested.messageId)) continue;
          seen.add(nested.messageId);
          const text = shellItemText(nested);
          if (!text) return null;
          const row = { id: nested.messageId, author: { role: 'assistant' }, channel: 'commentary',
            content: { content_type: 'text', parts: [text] },
            status: nested.completed === true ? 'finished_successfully' : 'in_progress', end_turn: false };
          out.push(row);
          pendingProse.push(row);
        }
      } else if (item?.type === 'mcp-tool-call' ||
          (item?.type === 'dynamic-tool-call' && item.tool === 'exec')) {
        sealBeforeTool();
      }
    }
    return out;
  }

  // Chat On Steroids' upstream fiber reader established that the modern page
  // model stores PUBLIC authored Markdown in turn.messages[*].content.parts.
  // Rendered innerText is not canonical Markdown, and `turn.items`/phase is
  // not a reliable completion contract for this shape. Export ONLY public
  // assistant prose; never copy tool calls, analysis, thoughts or credentials.
  function nativePublicMessages() {
    const nodes = [...document.querySelectorAll(TURN_SELECTORS)].filter(node => !onInactivePage(node));
    const seen = new Set();
    for (const node of nodes.reverse()) {
      const owner = node.closest?.('[data-turn-key]') || node;
      if (seen.has(owner)) continue;
      seen.add(owner);
      if (seen.size > MAX_CANDIDATES) break;
      const found = turnOf(owner) || turnOf(node);
      // GPT-6 can expose BOTH a typed shell and an older turn.messages
      // projection. The typed shell owns nested commentary that the flat
      // projection may omit. Prefer it when it has readable public messages,
      // otherwise fall back to the flat canonical source or guarded DOM.
      const shell = shellMessages(found?.turn);
      const messages = Array.isArray(shell) && shell.length ? shell : found?.turn?.messages;
      if (!Array.isArray(messages) || messages.length > 1024) continue;
      // CoS source chronology places tool steps *between* authored messages.
      // An MCP request is not permitted to overtake earlier prose in Harness'
      // append-only SSE. Give the browser watcher native tool-step evidence,
      // never just a timeout or a visible Stop/Send button.
      const steps = Array.isArray(found?.turn?.items)
        ? found.turn.items.flatMap(item => item?.type === 'chatgpt-reasoning-group' &&
            Array.isArray(item.items) ? item.items : [item]) : [];
      const toolCount = steps.length
        ? steps.filter(step => step?.type === 'mcp-tool-call' ||
            (step?.type === 'dynamic-tool-call' && step.tool === 'exec')).length
        : messages.filter(message => message?.author?.role === 'assistant' &&
            (message.recipient === 'api_tool.call_tool' || message.recipient === 'functions.exec')).length;
      const dynamicExec = steps.some(step => step?.type === 'dynamic-tool-call' && step.tool === 'exec');
      const eligible = message => {
        if (message?.author?.role !== 'assistant' ||
            message?.channel === 'analysis' ||
            (message?.metadata?.is_visually_hidden_from_conversation === true &&
              message.metadata?.is_thinking_preamble_message !== true) ||
            (message?.metadata?.is_visually_hidden === true &&
              message.metadata?.is_thinking_preamble_message !== true)) return false;
        if (message.recipient && message.recipient !== 'all') return false;
        return message.content?.content_type === 'text';
      };
      // Scan backwards for the latest message capable of ending the turn.
      // Completed commentary and trailing analysis are NOT terminal evidence.
      let terminalId = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.author?.role !== 'assistant' ||
            message?.channel === 'analysis' || message?.channel === 'commentary') continue;
        if (!['text', 'multimodal_text', 'image'].includes(message?.content?.content_type)) continue;
        if (message.end_turn === true && message.status === 'finished_successfully')
          terminalId = message.id;
        break;
      }
      const rows = [], identities = new Set();
      let bytes = 0;
      // CoS stores an ordered stream of original ChatGPT messages and tool
      // invocations. A tool-boundary may arrive while commentary still says
      // in_progress. Honour the causal boundary instead of deadlocking the
      // browser publisher until a final_answer that is several tools away.
      const sealedBeforeTool = new Set();
      let beforeTool = [];
      if (messages === found?.turn?.messages) {
        for (const source of messages) {
          const isToolBoundary = source?.recipient === 'api_tool.call_tool' ||
            (source?.author?.role === 'tool' &&
              (source?.author?.name === 'api_tool.call_tool' || source?.author?.name === 'functions.exec'));
          if (isToolBoundary) {
            for (const id of beforeTool) sealedBeforeTool.add(id);
            beforeTool = [];
          } else if (source?.author?.role === 'assistant' && source.recipient !== 'api_tool.call_tool' &&
              source.channel !== 'analysis' && source.content?.content_type === 'text') {
            beforeTool.push(source.id);
          }
        }
      }
      for (const message of messages) {
        if (!eligible(message) || typeof message.id !== 'string') continue;
        const parts = message.content.parts;
        const raw = Array.isArray(parts) ? parts.filter(x => typeof x === 'string').join('\n') : message.content.text;
        if (typeof raw !== 'string' || (!raw && message.id !== terminalId)) continue;
        const meta = message.metadata ?? {};
        const time = Number(message.create_time);
        const created = Number.isFinite(time) && time > 0
          ? Math.round(time < 10_000_000_000 ? time * 1000 : time) : null;
        const stable = (meta.working_turn_id || meta.turn_exchange_id) && created
          ? `assistant:${meta.working_turn_id || ''}:${meta.turn_exchange_id || ''}:${created}` : null;
        const id = typeof stable === 'string' && stable.length <= 190 && !identities.has(stable)
          ? stable : message.id;
        if (identities.has(id)) continue;
        identities.add(id);
        bytes += raw.length;
        if (bytes > 8_000_000 || rows.length >= 128) return { available: false, messages: [] };
        rows.push({ id, text: raw, completed: message.status === 'finished_successfully' ||
            (message.channel === 'commentary' && sealedBeforeTool.has(message.id)),
          terminal: message.id === terminalId });
      }
      const terminal = !!terminalId && rows.some(x => x.terminal && x.completed);
      // A successfully ended native turn seals ALL its earlier public authored
      // messages. In tool-heavy GPT-6 turns a commentary item can retain an
      // in_progress flag even after the final was durably completed; keeping
      // it ahead of the final would otherwise deadlock the ordered publisher.
      if (terminal) for (const row of rows) row.completed = true;
      return { available: true, messages: rows, terminal, toolCount, dynamicExec,
        turnKey: found?.key ?? null };
    }
    return { available: false, messages: [] };
  }

  const receive = event => {
    if (event.source !== window || event.origin !== location.origin ||
        (event.data?.type !== REQUEST && event.data?.type !== SNAPSHOT_REQUEST)) return;
    const { requestId, observedId } = event.data;
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) return;
    if (event.data.type === SNAPSHOT_REQUEST) {
      let snapshot;
      try { snapshot = nativePublicMessages(); }
      catch { snapshot = { available: false, messages: [] }; }
      window.postMessage({ type: SNAPSHOT_RESPONSE, requestId, ...snapshot }, location.origin);
      return;
    }
    if (typeof observedId !== 'string' || observedId.length > 256) return;
    let status;
    try { status = inspect(observedId); }
    catch { status = { terminal: false, available: false }; }
    window.postMessage({ type: RESPONSE, requestId, ...status }, location.origin);
  };
  window.addEventListener('message', receive);
  globalThis.__hhNativeTerminalReader = {
    stop() { window.removeEventListener('message', receive); },
  };
})();
