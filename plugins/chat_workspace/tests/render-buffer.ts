import {
    BoxRenderable,
    ScrollBoxRenderable,
    TextRenderable,
    createCliRenderer,
    type MouseEvent,
} from "../../../host/cli/node_modules/@opentui/core/index.js";

const HISTORY_SIZE = 4_000;
const RENDER_PAGE = 120;
const MAX_RENDER_PAGES = 2;
const STREAM_INTERVAL_MS = 35;
const STREAM_ID = HISTORY_SIZE;

type Entry = {
    id: number;
    text: string;
};

type StreamEvent = {
    name: string;
    date: string;
    page_moi_nhat: boolean;
};

type PageDirection = "older" | "newer";

const LATEST_PAGE_START = Math.max(0, HISTORY_SIZE - RENDER_PAGE);
const TOTAL_SIZE = HISTORY_SIZE + 1;

// Chỉ thay nguồn dữ liệu của bản smooth cũ:
// - dữ liệu cũ nằm trong DB mô phỏng
// - page mới nhất nằm trong buffer nóng riêng để tiếp tục stream
const databaseBuffer: Entry[] = Array.from({ length: LATEST_PAGE_START }, (_, id) => ({
    id,
    text: `${String(id).padStart(6, "0")}  ${"render-buffer text ".repeat(4)}item-${id}`,
}));

const latestPageBuffer: Entry[] = [
    ...Array.from({ length: HISTORY_SIZE - LATEST_PAGE_START }, (_, index) => {
        const id = LATEST_PAGE_START + index;
        return {
            id,
            text: `${String(id).padStart(6, "0")}  ${"render-buffer text ".repeat(4)}item-${id}`,
        };
    }),
    {
        id: STREAM_ID,
        text: `${String(STREAM_ID).padStart(6, "0")}  assistant: `,
    },
];

// Giữ nguyên cấu trúc renderBuffer của bản smooth.
let renderBuffer: number[] = [];
let renderStart = LATEST_PAGE_START;
let renderEnd = HISTORY_SIZE;
let loading = false;
let pageLoadRequest: PageDirection | null = null;

const eventBuffer: StreamEvent[] = [];
let processingEventBuffer = false;

function sourceEntry(id: number): Entry {
    if (id >= LATEST_PAGE_START) {
        const entry = latestPageBuffer[id - LATEST_PAGE_START];
        if (!entry) throw new Error(`latest page entry ${id} is unavailable`);
        return entry;
    }

    const entry = databaseBuffer[id];
    if (!entry) throw new Error(`database entry ${id} is unavailable`);
    return entry;
}

function range(start: number, end: number): number[] {
    const from = Math.max(0, start);
    const to = Math.min(TOTAL_SIZE, end);
    return Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index);
}

function initializeRenderBuffer(): void {
    renderBuffer = range(renderStart, renderEnd);
}

const renderer = await createCliRenderer({
    exitOnCtrlC: false,
});

const root = new BoxRenderable(renderer, {
    id: "root",
    width: "100%",
    height: "100%",
    flexDirection: "column",
});

const status = new TextRenderable(renderer, {
    id: "status",
    width: "100%",
    height: 1,
    content: "",
});

let scroll!: ScrollBoxRenderable;

function viewportHeight(): number {
    return Math.max(1, scroll.viewport.getLayoutNode().getComputedLayout().height);
}

function atTop(): boolean {
    return scroll.scrollTop <= 0;
}

function atBottom(): boolean {
    return scroll.scrollTop + viewportHeight() >= scroll.scrollHeight;
}

function updateStatus(note = ""): void {
    const first = renderBuffer[0] ?? -1;
    const last = renderBuffer[renderBuffer.length - 1] ?? -1;
    status.content = `renderBuffer=${renderBuffer.length} [${first}..${last}]${note ? `  ${note}` : ""}`;
    scroll.title = `renderBuffer ${first}..${last}`;
}

function clearRenderedChildren(): void {
    for (const child of scroll.getChildren()) scroll.remove(child.id);
}

function renderCurrentBuffer(): void {
    clearRenderedChildren();
    for (const id of renderBuffer) {
        const entry = sourceEntry(id);
        scroll.add(new TextRenderable(renderer, {
            id: `render-row-${id}`,
            width: "100%",
            height: id === STREAM_ID ? "auto" : 1,
            content: entry.text,
        }));
    }
    updateStatus();
}

function loadOlder(): void {
    if (loading || renderStart <= 0) return;
    loading = true;

    const oldTop = scroll.scrollTop;
    const addStart = Math.max(0, renderStart - RENDER_PAGE);
    const added = range(addStart, renderStart);

    renderBuffer = [...added, ...renderBuffer];
    renderStart = addStart;

    let removed = 0;
    const max = RENDER_PAGE * MAX_RENDER_PAGES;
    if (renderBuffer.length > max) {
        removed = renderBuffer.length - max;
        renderBuffer.splice(renderBuffer.length - removed, removed);
        renderEnd -= removed;
    }

    renderCurrentBuffer();

    // Giữ nguyên hành vi của bản smooth đã test.
    scroll.scrollTop = oldTop + added.length;
    updateStatus(`loaded older +${added.length}${removed ? `, moved newer -${removed}` : ""}`);
    loading = false;
}

function loadNewer(): void {
    if (loading || renderEnd >= TOTAL_SIZE) return;
    loading = true;

    const oldTop = scroll.scrollTop;
    const addEnd = Math.min(TOTAL_SIZE, renderEnd + RENDER_PAGE);
    const added = range(renderEnd, addEnd);

    renderBuffer = [...renderBuffer, ...added];
    renderEnd = addEnd;

    let removed = 0;
    const max = RENDER_PAGE * MAX_RENDER_PAGES;
    if (renderBuffer.length > max) {
        removed = renderBuffer.length - max;
        renderBuffer.splice(0, removed);
        renderStart += removed;
    }

    renderCurrentBuffer();

    // Giữ nguyên hành vi của bản smooth đã test.
    scroll.scrollTop = Math.max(0, oldTop - removed);
    updateStatus(`loaded newer +${added.length}${removed ? `, moved older -${removed}` : ""}`);
    loading = false;
}

function requestPageLoad(direction: PageDirection | null): void {
    if (direction === null || pageLoadRequest !== null) return;
    if (direction === "older" && atTop() && renderStart > 0) pageLoadRequest = "older";
    if (direction === "newer" && atBottom() && renderEnd < TOTAL_SIZE) pageLoadRequest = "newer";
}

scroll = new ScrollBoxRenderable(renderer, {
    id: "render-scroll",
    width: "100%",
    flexGrow: 1,
    minHeight: 0,
    border: true,
    scrollY: true,
    stickyScroll: false,
    contentOptions: {
        flexDirection: "column",
        width: "100%",
    },
    onMouseScroll(event: MouseEvent) {
        const direction = event.scroll?.direction === "up"
            ? "older"
            : event.scroll?.direction === "down"
                ? "newer"
                : null;

        queueMicrotask(() => requestPageLoad(direction));
    },
});

root.add(status);
root.add(scroll);
renderer.root.add(root);

initializeRenderBuffer();
renderCurrentBuffer();

setTimeout(() => {
    scroll.scrollTop = Math.max(0, scroll.scrollHeight - viewportHeight());
    updateStatus("scroll uses renderBuffer only");
}, 0);

renderer.keyInput.on("keypress", (key) => {
    if (key.name === "q" || (key.ctrl && key.name === "c")) {
        clearInterval(streamTimer);
        renderer.destroy();
        process.exit(0);
    }

    if (key.name === "up" || key.name === "pageup" || key.name === "home") {
        queueMicrotask(() => requestPageLoad("older"));
    } else if (key.name === "down" || key.name === "pagedown" || key.name === "end") {
        queueMicrotask(() => requestPageLoad("newer"));
    }
});

// Giữ nguyên cách bản smooth thêm item stream vào renderBuffer.
renderBuffer.push(STREAM_ID);
renderEnd += 1;
renderCurrentBuffer();
updateStatus("loop: check/load source -> latest page -> render");

let tokenIndex = 0;

function checkPageRequest(): PageDirection | null {
    const request = pageLoadRequest;
    pageLoadRequest = null;
    return request;
}

function restoreRenderFromSource(direction: PageDirection): void {
    if (direction === "older") loadOlder();
    else loadNewer();
}

function updateEvent(event: StreamEvent): void {
    // Stream chỉ thay history owner cũ bằng latestPageBuffer.
    const entry = sourceEntry(STREAM_ID);
    entry.text += event.name;

    if (event.page_moi_nhat) {
        const rendered = scroll.content.findDescendantById(`render-row-${STREAM_ID}`);
        if (rendered instanceof TextRenderable) rendered.content = entry.text;
    }
}

function processEventBuffer(): void {
    if (processingEventBuffer) return;
    processingEventBuffer = true;

    try {
        while (eventBuffer.length > 0) {
            const event = eventBuffer[0]!;

            const request = checkPageRequest();
            if (request !== null) restoreRenderFromSource(request);

            event.page_moi_nhat = renderEnd === TOTAL_SIZE;
            updateEvent(event);
            eventBuffer.shift();
        }
    } finally {
        processingEventBuffer = false;
    }
}

function enqueueStreamToken(): void {
    tokenIndex += 1;

    eventBuffer.push({
        name: `${tokenIndex} `,
        date: new Date().toISOString(),
        page_moi_nhat: false,
    });

    processEventBuffer();
}

const streamTimer = setInterval(enqueueStreamToken, STREAM_INTERVAL_MS);
