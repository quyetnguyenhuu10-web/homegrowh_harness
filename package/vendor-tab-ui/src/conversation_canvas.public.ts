/** Repository → conversation canvas shared by the Codex and Antigravity panels.
 * All data and actions are delegated to the Host-scoped conversation capability. */
type Conversation = { id: string; title: string; repositoryPath: string };
type Repository = { path: string; name: string };
export type ConversationCanvasAPI = {
  repositories(): Promise<Repository[]>;
  /** Host-scoped live repository catalog; replay + add/remove snapshots, not polling. */
  subscribeRepositories(listener: (repositories: Repository[]) => void): () => void;
  /** One-shot authoritative reconciliation after create or stale-owner errors. */
  query(): Promise<Conversation[]>;
  subscribeConversations(listener: (entries: Conversation[]) => void): () => void;
  create?(input: { repositoryPath: string }): Promise<{ conversationId: string }>;
  open?(input: { conversationId: string; target: "extension_panel" }): Promise<void>;
  /** Independent extension documents only emit navigation intentions. Their
   * real catalog/selection is later supplied by the conversation owner. */
  requestCreate?(repositoryPath: string): void;
  requestOpen?(conversationId: string): void;
};
export type ConversationCanvasOptions = {
  vendorId?: string;
  prefix: string;
  label: string;
  onOpen(conversationId: string): void;
  onHide?(): void;
  reportError(cause: unknown): unknown;
};

type Point = { x: number; y: number };
type GraphEdge = { from: string; to: string; path: SVGPathElement };
const REPO_WIDTH = 208;
const CHAT_WIDTH = 204;
const REPO_HEIGHT = 52;
const CHAT_HEIGHT = 46;
const CHAT_GAP = 66;
const REPO_GAP = 88;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 1.8;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const shortName = (path: string) => path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) || path;

function element<K extends keyof HTMLElementTagNameMap>(name: K, className?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(name);
  if (className) result.className = className;
  return result;
}

/** The chat shape is the exact path of CalendarChat24Regular.svg, the vendor
 * pill's Chat tab asset. Both graph icons use real inline SVG, not Unicode. */
function canvasIcon(kind: "folder" | "chat"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("width", "20");
  icon.setAttribute("height", "20");
  icon.setAttribute("fill", "none");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  if (kind === "chat") {
    path.setAttribute("fill", "currentColor");
    path.setAttribute("d", "M17.75 3A3.25 3.25 0 0 1 21 6.25v5.77a6.5 6.5 0 0 0-1.5-.707V8.5h-15v9.25c0 .966.784 1.75 1.75 1.75h5.063q.128.393.302.764L11.39 21H6.25A3.25 3.25 0 0 1 3 17.75V6.25A3.25 3.25 0 0 1 6.25 3zm0 1.5H6.25A1.75 1.75 0 0 0 4.5 6.25V7h15v-.75a1.75 1.75 0 0 0-1.75-1.75m1.75 7.874a5.5 5.5 0 0 1 1.5.882a5.501 5.501 0 0 1-6.166 9.058l-2.187.666a.5.5 0 0 1-.624-.625l.666-2.186A5.5 5.5 0 0 1 17.475 12h.026c.705 0 1.38.133 1.999.374m.002 4.627a.5.5 0 1 0 0-1H15.5a.5.5 0 1 0 0 1zm-4.001 2h2a.5.5 0 1 0 0-1h-2a.5.5 0 0 0 0 1");
  } else {
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("d", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z");
  }
  icon.append(path);
  return icon;
}

/** The repository card itself creates a conversation. Dragging never triggers create/open. */
export function createConversationNavigationUI(outlet: HTMLElement, api: ConversationCanvasAPI,
  options: ConversationCanvasOptions) {
  const panel = element("section", `${options.prefix}-conversations-overlay hh-graph`);
  panel.hidden = true;
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-label", `Điều hướng hội thoại ${options.label}`);
  const search = element("input", "hh-graph__search"); search.type = "search";
  search.placeholder = "Tìm repo…"; search.setAttribute("aria-label", "Tìm repo");
  const status = element("div", "hh-graph__status"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const viewport = element("div", "hh-graph__viewport"); viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "Canvas repo và hội thoại. Kéo chuột trái trên nền để di chuyển, cuộn bánh xe để phóng to hoặc thu nhỏ.");
  const world = element("div", "hh-graph__world");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("hh-graph__edges"); svg.setAttribute("aria-hidden", "true");
  const nodes = element("div", "hh-graph__nodes");
  world.append(svg, nodes); viewport.append(world, search, status);
  panel.append(viewport); outlet.append(panel);

  let disposed = false, revision = 0, busy = false, openedId = "";
  let entries: Conversation[] = [], repositories: Repository[] = [];
  let repositoryRevision = 0, repositoryReady = false, dirty = true;
  const pending = new Map<string, Conversation>();
  const invalidIds = new Set<string>();
  const positions = new Map<string, Point>();
  const edges: GraphEdge[] = [];
  let scale = 1, tx = 0, ty = 0, hasFit = false;
  const repoKey = (path: string) => `repo:${path}`;
  const chatKey = (id: string) => `chat:${id}`;

  const setStatus = (message: string, error = false) => {
    if (disposed) return;
    status.textContent = message;
    status.setAttribute("role", error ? "alert" : "status");
  };
  const report = (cause: unknown) => setStatus(JSON.stringify(options.reportError(cause), null, 2), true);
  const hide = () => { panel.hidden = true; ++revision; };
  const close = () => { hide(); options.onHide?.(); };
  const unknownOwner = (cause: unknown) => typeof cause === "object" && cause !== null
    && "operation" in cause && cause.operation === "conversation"
    && "message" in cause && cause.message === "Unknown conversation owner";
  const reconcile = async () => {
    const current = await api.query();
    if (disposed) return;
    entries = current;
    for (const entry of current) pending.delete(entry.id);
    render();
  };
  const view = () => {
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  };
  const point = (key: string, fallback: Point): Point => {
    let value = positions.get(key);
    if (!value) { value = { ...fallback }; positions.set(key, value); }
    return value;
  };
  const updateEdges = () => {
    for (const edge of edges) {
      const a = positions.get(edge.from), b = positions.get(edge.to);
      if (!a || !b) continue;
      const x1 = a.x + REPO_WIDTH, y1 = a.y + REPO_HEIGHT / 2;
      const x2 = b.x, y2 = b.y + CHAT_HEIGHT / 2;
      const bend = Math.max(60, Math.abs(x2 - x1) * 0.48);
      edge.path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
    }
  };
  const setZoom = (next: number, cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2) => {
    const old = scale; scale = clamp(next, MIN_ZOOM, MAX_ZOOM);
    tx = cx - (cx - tx) * scale / old;
    ty = cy - (cy - ty) * scale / old;
    view();
  };
  const fit = () => {
    if (!viewport.clientWidth || !viewport.clientHeight || !nodes.children.length) return;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const child of Array.from(nodes.children)) {
      const key = (child as HTMLElement).dataset.nodeKey;
      if (!key) continue;
      const p = positions.get(key);
      if (!p) continue;
      const width = key.startsWith("repo:") ? REPO_WIDTH : CHAT_WIDTH;
      left = Math.min(left, p.x); top = Math.min(top, p.y);
      right = Math.max(right, p.x + width);
      bottom = Math.max(bottom, p.y + (key.startsWith("repo:") ? REPO_HEIGHT : CHAT_HEIGHT));
    }
    if (!Number.isFinite(left)) return;
    const height = Math.max(1, viewport.clientHeight - 48);
    scale = clamp(Math.min((viewport.clientWidth - 48) / (right - left || 1),
      (height - 48) / (bottom - top || 1), 1), MIN_ZOOM, MAX_ZOOM);
    tx = (viewport.clientWidth - (right + left) * scale) / 2;
    ty = 48 + (height - (bottom + top) * scale) / 2;
    hasFit = true; view();
  };
  const open = async (id: string) => {
    if (busy || disposed || pending.has(id) || invalidIds.has(id)) return;
    if (api.requestOpen) {
      // Only presentation changes locally. Backend allocation and authorization
      // still follow the Desktop intent; the Chat viewport shows pending state.
      options.onOpen(id);
      api.requestOpen(id);
      return;
    }
    if (!api.open) return;
    busy = true;
    try {
      await api.open({ conversationId: id, target: "extension_panel" });
      if (!disposed) { openedId = id; options.onOpen(id); close(); }
    } catch (cause) {
      if (unknownOwner(cause)) {
        try {
          await reconcile();
          if (!disposed && !entries.some(entry => entry.id === id)) {
            invalidIds.add(id);
            render();
            setStatus("Hội thoại không còn trong dữ liệu hiện tại. Canvas đã loại bỏ node không hợp lệ.", true);
            return;
          }
        } catch { /* Preserve the original owner error if reconciliation fails. */ }
      }
      report(cause);
    }
    finally { busy = false; }
  };
  const create = async (path: string) => {
    if (busy || disposed || !repositories.some(repo => repo.path === path)) return;
    if (api.requestCreate) { setStatus("Đang tạo hội thoại…"); api.requestCreate(path); return; }
    if (!api.create) return;
    busy = true;
    try {
      const result = await api.create({ repositoryPath: path });
      if (disposed) return;
      // The authoritative catalog can arrive before the create acknowledgement.
      // Only show an optimistic node if that catalog has not already arrived.
      if (!entries.some(entry => entry.id === result.conversationId)) {
        pending.set(result.conversationId, { id: result.conversationId,
          repositoryPath: path, title: "Hội thoại mới" });
      }
      render();
      // The request completed, but the Workspace catalog event can still be
      // in flight. Do not expose a clickable ID until the backend confirms it.
      if (pending.has(result.conversationId)) {
        await reconcile();
        if (!disposed && pending.has(result.conversationId)) {
          pending.delete(result.conversationId);
          render();
          setStatus("Hội thoại mới chưa xuất hiện trong dữ liệu của Workspace. Vui lòng tạo lại.", true);
          return;
        }
      }
      setStatus("");
    } catch (cause) { report(cause); }
    finally { busy = false; }
  };

  const draggable = (node: HTMLButtonElement, key: string, click: () => void) => {
    let drag: { id: number; x: number; y: number; start: Point; moved: boolean } | undefined;
    let skipClick = false;
    node.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      const start = positions.get(key); if (!start) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: { ...start }, moved: false };
      node.setPointerCapture?.(event.pointerId); event.stopPropagation();
    });
    node.addEventListener("pointermove", event => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = (event.clientX - drag.x) / scale, dy = (event.clientY - drag.y) / scale;
      if (Math.hypot(dx, dy) > 4 / scale) drag.moved = true;
      if (!drag.moved) return;
      const next = positions.get(key)!;
      next.x = drag.start.x + dx; next.y = drag.start.y + dy;
      node.style.left = `${next.x}px`; node.style.top = `${next.y}px`; updateEdges();
    });
    const end = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      skipClick = drag.moved; drag = undefined;
      if (node.hasPointerCapture?.(event.pointerId)) node.releasePointerCapture(event.pointerId);
    };
    node.addEventListener("pointerup", end);
    node.addEventListener("pointercancel", end);
    node.addEventListener("click", () => {
      if (skipClick) { skipClick = false; return; }
      click();
    });
  };

  function render() {
    if (disposed) return;
    if (panel.hidden) {dirty=true;return;}
    dirty=false;
    nodes.replaceChildren(); svg.replaceChildren(); edges.length = 0;
    const filter = search.value.trim().toLocaleLowerCase();
    const all = new Map<string, Conversation>();
    for (const entry of pending.values()) all.set(entry.id, entry);
    for (const entry of entries) if (!invalidIds.has(entry.id)) all.set(entry.id, entry);
    const byRepo = new Map<string,Conversation[]>();
    for(const entry of all.values()){
      let group=byRepo.get(entry.repositoryPath);
      if(!group){group=[];byRepo.set(entry.repositoryPath,group);}
      group.push(entry);
    }
    let y = 60, shown = 0;
    for (const repo of repositories) {
      const conversations = byRepo.get(repo.path) ?? [];
      const matchesRepo = `${repo.name} ${repo.path}`.toLocaleLowerCase().includes(filter);
      if (filter && !matchesRepo) continue;
      const visible = conversations;
      shown++;
      const groupHeight = Math.max(75, visible.length * CHAT_GAP);
      const id = repoKey(repo.path);
      const repoPoint = point(id, { x: 48, y: y + (groupHeight - REPO_HEIGHT) / 2 });
      const card = element("button", "hh-graph__node hh-graph__node--repo");
      card.type = "button"; card.dataset.nodeKey = id; card.title = repo.path;
      card.setAttribute("aria-label", `Tạo hội thoại trong ${repo.path}`);
      const symbol = element("span", "hh-graph__node-icon"); symbol.append(canvasIcon("folder"));
      const content = element("span", "hh-graph__node-text");
      const name = element("strong"); name.textContent = repo.name || shortName(repo.path);
      content.append(name); card.append(symbol, content);
      card.style.left = `${repoPoint.x}px`; card.style.top = `${repoPoint.y}px`;
      draggable(card, id, () => { void create(repo.path); }); nodes.append(card);
      for (let index = 0; index < visible.length; index++) {
        const conversation = visible[index]!;
        const chatId = chatKey(conversation.id);
        const chatPoint = point(chatId, { x: 330, y: y + index * CHAT_GAP });
        const chat = element("button", "hh-graph__node hh-graph__node--chat");
        chat.type = "button"; chat.dataset.nodeKey = chatId; chat.dataset.conversationId = conversation.id;
        chat.title = conversation.title; chat.setAttribute("aria-label", `Mở hội thoại ${conversation.title}`);
        if (pending.has(conversation.id)) {
          chat.disabled = true;
          chat.setAttribute("aria-busy", "true");
        }
        if (conversation.id === openedId) chat.setAttribute("aria-current", "true");
        if (pending.has(conversation.id)) chat.classList.add("hh-graph__node--new");
        const bubble = element("span", "hh-graph__chat-icon"); bubble.append(canvasIcon("chat"));
        const chatTitle = element("span", "hh-graph__node-text"); chatTitle.textContent = conversation.title;
        chat.append(bubble, chatTitle);
        chat.style.left = `${chatPoint.x}px`; chat.style.top = `${chatPoint.y}px`;
        draggable(chat, chatId, () => { void open(conversation.id); }); nodes.append(chat);
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.classList.add("hh-graph__edge");
        if (pending.has(conversation.id)) path.classList.add("hh-graph__edge--new");
        svg.append(path); edges.push({ from: id, to: chatId, path });
      }
      y += groupHeight + REPO_GAP;
    }
    if (!shown && !repositories.length) {
      const empty = element("p", "hh-graph__empty"); empty.textContent = "Chưa có repository được đăng ký.";
      nodes.append(empty);
    } else if (!shown) {
      const empty = element("p", "hh-graph__empty"); empty.textContent = "Không tìm thấy repo.";
      nodes.append(empty);
    }
    updateEdges(); view();
    if (!hasFit && !panel.hidden && shown) fit();
  }
  const unsubscribe = api.subscribeConversations(values => {
    if (disposed) return;
    entries = values;
    // Catalog notifications may overtake the create acknowledgement or arrive
    // out of order; a snapshot without this ID does not prove its creation
    // failed. The one-shot backend query in create() resolves the remainder.
    for (const entry of values) pending.delete(entry.id);
    render();
  });
  const unsubscribeRepositories = api.subscribeRepositories(values => {
    if (disposed) return;
    ++repositoryRevision;
    repositoryReady = true;
    repositories = values;
    setStatus("");
    render();
  });
  panel.addEventListener("keydown", event => { if (event.key === "Escape") close(); });
  search.addEventListener("input", () => { hasFit = false; render(); });
  viewport.addEventListener("wheel", event => {
    if ((event.target as Element | null)?.closest?.(".hh-graph__search")) return;
    event.preventDefault();
    const rect = viewport.getBoundingClientRect();
    setZoom(scale * Math.exp(-event.deltaY * 0.0015),
      event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
  let pan: { id: number; x: number; y: number; tx: number; ty: number } | undefined;
  viewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 || (event.target as Element | null)?.closest?.(".hh-graph__node, .hh-graph__search")) return;
    pan = { id: event.pointerId, x: event.clientX, y: event.clientY, tx, ty };
    viewport.setPointerCapture?.(event.pointerId);
  });
  viewport.addEventListener("pointermove", event => {
    if (!pan || pan.id !== event.pointerId) return;
    tx = pan.tx + event.clientX - pan.x; ty = pan.ty + event.clientY - pan.y; view();
  });
  const stopPan = (event: PointerEvent) => {
    if (!pan || pan.id !== event.pointerId) return;
    pan = undefined;
    if (viewport.hasPointerCapture?.(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
  };
  viewport.addEventListener("pointerup", stopPan);
  viewport.addEventListener("pointercancel", stopPan);
  return {
    async show() {
      if (disposed) return;
      panel.hidden = false;
      const current = ++revision;
      if (repositoryReady) { if(dirty)render();else if(!hasFit)fit();return; }
      setStatus("Đang tải repository…");
      const expectedRepositoryRevision = repositoryRevision;
      try {
        const values = await api.repositories();
        if (disposed || revision !== current) return;
        // Never overwrite a newer repository notification with a stale fetch.
        if (expectedRepositoryRevision === repositoryRevision) {
          repositories = values;
          repositoryReady = true;
        }
        setStatus(""); render(); if (!hasFit) fit();
      } catch (cause) { if (current === revision) report(cause); }
    },
    hide,
    dispose() { disposed = true; ++revision; unsubscribe(); unsubscribeRepositories(); panel.remove(); },
  };
}
