// UI experiment only: every event and result below is synthetic.
const calls = [
  {
    id: 't01', tool: 'read', glyph: '▤', phase: 'Khảo sát', time: '17:42:04', duration: '84 ms',
    title: 'Đọc renderer', target: 'package/chat-ui-react/src/presentation/tool_renderer.types.ts',
    input: 'read({ paths: [".../tool_renderer.types.ts"] })',
    output: '52 lines · ToolPresentation, ToolFrame, ToolRenderState', kind: 'file',
    detail: 'Xác định kiểu dữ liệu hiển thị cho tool group.',
  },
  {
    id: 't02', tool: 'web.search', glyph: '⌕', phase: 'Khảo sát', time: '17:42:05', duration: '528 ms',
    title: 'Tra hướng dẫn UX', target: 'web interface accessibility',
    input: 'search("tool output group accessibility patterns")',
    output: '3 references · keyboard navigation · focus · live regions', kind: 'network',
    detail: 'Tổng hợp quy tắc điều hướng bàn phím và phản hồi trạng thái.',
  },
  {
    id: 't03', tool: 'edit_file', glyph: '+', phase: 'Thay đổi', time: '17:42:07', duration: '146 ms',
    title: 'Cập nhật nhóm tool', target: 'package/chat-ui-react/src/presentation/tools/group.tsx',
    input: 'edit_file({ path: ".../tools/group.tsx", edits: 2 })',
    output: 'Updated · +18 / −3 lines · tool-group state renderer', kind: 'edit',
    detail: 'Thêm trạng thái loading, result và cơ chế mở rộng chi tiết.',
  },
  {
    id: 't04', tool: 'TerminalRun', glyph: '›_', phase: 'Kiểm thử', time: '17:42:09', duration: '1.24 s',
    title: 'Kiểm tra kiểu', target: 'npm run typecheck',
    input: 'TerminalRun({ command: "npm run typecheck" })',
    output: 'TS2322: Type "ToolState" is not assignable to "RenderState"\nFound 1 error · exit code 2', kind: 'terminal',
    detail: 'Lần kiểm tra đầu tiên thất bại; sự kiện này được giữ nguyên trong trace.', fail: true,
  },
  {
    id: 't05', tool: 'read', glyph: '▤', phase: 'Thay đổi', time: '17:42:11', duration: '59 ms',
    title: 'Xem contract kiểu', target: 'package/chat-ui-react/src/presentation/tools/types.ts',
    input: 'read({ paths: [".../tools/types.ts"] })',
    output: 'RenderState = pending | running | completed | failed', kind: 'file',
    detail: 'Đọc lại contract trạng thái trước khi sửa sai lệch kiểu.',
  },
  {
    id: 't06', tool: 'edit_file', glyph: '+', phase: 'Thay đổi', time: '17:42:12', duration: '112 ms',
    title: 'Sửa mapping trạng thái', target: 'package/chat-ui-react/src/presentation/tools/group.tsx',
    input: 'edit_file({ path: ".../tools/group.tsx", edits: 1 })',
    output: 'Updated · +4 / −2 lines · exhaustive status mapping', kind: 'edit',
    detail: 'Sửa mapping để tương thích với public type hiện có.',
  },
  {
    id: 't07', tool: 'TerminalRun', glyph: '›_', phase: 'Kiểm thử', time: '17:42:14', duration: '2.13 s',
    title: 'Chạy test & typecheck', target: 'npm run typecheck && npm test',
    input: 'TerminalRun({ command: "npm run typecheck && npm test" })',
    output: 'typecheck: PASS\ntests: 18 passed, 0 failed · exit code 0', kind: 'terminal',
    detail: 'Bản sửa vượt qua kiểm tra kiểu và bộ test giả lập.',
  },
  {
    id: 't08', tool: 'view_image', glyph: '▧', phase: 'Kiểm thử', time: '17:42:17', duration: '306 ms',
    title: 'Xem giao diện', target: 'artifacts/tool-group-preview.png',
    input: 'view_image({ path: ".../tool-group-preview.png" })',
    output: 'Preview opened · 1440 × 900 · dark UI', kind: 'image',
    detail: 'Kiểm tra ảnh giao diện sau khi hoàn thành thay đổi.',
  },
];

const directions = [
  { key: 'stack', number: '01', title: 'Stack', subtitle: 'Compact accordion', skill: 'Framed sheet', desc: 'Ưu tiên chiều dọc và mở từng kết quả khi cần.' },
  { key: 'timeline', number: '02', title: 'Trace', subtitle: 'Vertical timeline', skill: 'Accent ladder', desc: 'Đọc chuỗi thao tác theo thời gian và quan hệ trước–sau.' },
  { key: 'board', number: '03', title: 'Board', subtitle: 'Status lanes', skill: 'Achromatic ledger', desc: 'Phân tách tool đang đợi, đang chạy và đã hoàn tất.' },
  { key: 'console', number: '04', title: 'Console', subtitle: 'Live event stream', skill: 'Data terminal', desc: 'Hiển thị nhật ký mật độ cao cho người dùng kỹ thuật.' },
  { key: 'tree', number: '05', title: 'Tree', subtitle: 'Nested execution', skill: 'True-black flat', desc: 'Nhóm thao tác theo pha giống cây công việc IDE.' },
  { key: 'inspector', number: '06', title: 'Inspector', subtitle: 'Master / detail', skill: 'Editorial greeting', desc: 'Chọn tool ở danh sách trái, đọc đầu vào và đầu ra bên phải.' },
];

const maxFrame = calls.length * 2;
const perPanelSelection = new Map();
const expandedPhases = new Set(['Khảo sát', 'Thay đổi', 'Kiểm thử']);
let frame = 9;
let playing = false;
let intervalId;

const panels = document.querySelector('#panels');
const playButton = document.querySelector('#play');
const nextButton = document.querySelector('#next');
const resetButton = document.querySelector('#reset');
const slider = document.querySelector('#scrub');
const speed = document.querySelector('#speed');
const runtimeState = document.querySelector('#runtime-state');
const frameLabel = document.querySelector('#frame-label');
slider.max = String(maxFrame);

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function statusAt(index) {
  if (frame >= index * 2 + 2) return calls[index].fail ? 'failed' : 'done';
  if (frame === index * 2 + 1) return 'running';
  return 'queued';
}
function statusText(s) { return ({ done: 'Hoàn tất', running: 'Đang chạy', queued: 'Chờ', failed: 'Thất bại' })[s]; }
function count(s) { return calls.filter((_, index) => statusAt(index) === s).length; }
function focusedCall(variant) {
  const explicitly = perPanelSelection.get(variant);
  const active = explicitly ? calls.find((x) => x.id === explicitly) : null;
  if (active) return active;
  const lastVisible = Math.max(0, Math.min(calls.length - 1, Math.floor((frame - 1) / 2)));
  return calls[lastVisible];
}
function flag(s, title = '') { return '<span class="flag flag-' + s + '">' + esc(title || statusText(s)) + '</span>'; }
function tinyStatus(s) { return '<span class="tiny-status ' + s + '" title="' + statusText(s) + '"></span>'; }
function mark(call) { return '<span class="tool-glyph" aria-hidden="true">' + esc(call.glyph) + '</span>'; }
function selectable(call, variant, extraClass = '') {
  const s = statusAt(calls.indexOf(call));
  const chosen = focusedCall(variant).id === call.id;
  return 'data-select="' + call.id + '" data-variant="' + variant + '" class="' + extraClass + (chosen ? ' selected' : '') + '" aria-pressed="' + chosen + '"';
}
function payload(call, compact = false) {
  const s = statusAt(calls.indexOf(call));
  const output = s === 'queued' ? 'Chưa bắt đầu. Nhấn Chạy để xem dữ liệu.' : s === 'running' ? 'Đang nhận phản hồi từ tool…' : call.output;
  return '<div class="payload ' + (compact ? 'compact' : '') + '">' +
    '<div class="payload-caption">Request</div><code class="payload-code">' + esc(call.input) + '</code>' +
    '<div class="payload-caption">Result ' + flag(s) + '</div><pre class="payload-output">' + esc(output) + '</pre>' +
    (compact ? '' : '<div class="payload-note">' + esc(call.detail) + '</div>') +
    '</div>';
}
function renderStack() {
  const chosen = focusedCall('stack');
  return '<div class="stack-summary"><strong>' + count('done') + '</strong> completed <span>·</span> ' + count('failed') + ' failed <span>·</span> ' + count('running') + ' active</div>' +
    '<div class="stack-list">' + calls.map((call, i) => {
      const s = statusAt(i), open = call.id === chosen.id;
      return '<div class="stack-item st-' + s + '">' +
        '<button type="button" ' + selectable(call, 'stack', 'stack-trigger') + ' aria-expanded="' + open + '">' +
        mark(call) + '<span class="item-main"><b>' + esc(call.tool) + '</b><small>' + esc(call.title) + '</small></span>' + tinyStatus(s) + '<span class="stack-chevron">' + (open ? '⌄' : '›') + '</span></button>' +
        (open ? payload(call, true) : '') + '</div>';
    }).join('') + '</div>';
}
function renderTimeline() {
  const chosen = focusedCall('timeline');
  return '<div class="trace-topline"><span>Execution trace</span><span>17:42 — session 038</span></div>' +
    '<div class="trace-items">' + calls.map((call, i) => {
      const s = statusAt(i), open = chosen.id === call.id;
      return '<div class="trace-event st-' + s + '">' +
        '<div class="trace-track"><span class="trace-dot"></span></div>' +
        '<div class="trace-body"><button type="button" ' + selectable(call, 'timeline', 'trace-trigger') + '>' +
        '<span class="trace-time">' + esc(call.time.slice(-8)) + '</span><span class="trace-title">' + esc(call.title) + '</span>' +
        '<span class="trace-duration">' + esc(call.duration) + '</span></button>' +
        '<div class="trace-action"><span>' + esc(call.tool) + '</span>' + flag(s) + '</div>' +
        (open ? '<div class="trace-detail"><div>' + esc(call.target) + '</div><p>' + esc(s === 'queued' ? 'Chưa bắt đầu' : s === 'running' ? 'Đang thực thi…' : call.output) + '</p></div>' : '') +
        '</div></div>';
    }).join('') + '</div>';
}
function renderBoard() {
  const lanes = [
    { label: 'Chờ', type: 'queued', subset: (s) => s === 'queued' },
    { label: 'Đang chạy', type: 'running', subset: (s) => s === 'running' },
    { label: 'Đã xử lý', type: 'done', subset: (s) => s === 'done' || s === 'failed' },
  ];
  return '<div class="board-summary"><b>' + count('done') + '/' + calls.length + '</b> tool calls processed <span>Run #038</span></div>' +
    '<div class="board-columns">' + lanes.map((lane) => {
      const items = calls.filter((_, i) => lane.subset(statusAt(i)));
      return '<div class="board-lane lane-' + lane.type + '"><div class="lane-header"><span>' + lane.label + '</span><b>' + items.length + '</b></div>' +
        (items.length ? items.map((call) => {
          const s = statusAt(calls.indexOf(call));
          return '<button type="button" ' + selectable(call, 'board', 'board-ticket') + '>' +
            '<small>' + mark(call) + esc(call.tool) + '</small><strong>' + esc(call.title) + '</strong><span class="ticket-foot">' + esc(call.id.toUpperCase()) + ' ' + tinyStatus(s) + '</span></button>';
        }).join('') : '<div class="empty-lane">—</div>') + '</div>';
    }).join('') + '</div>' +
    '<div class="board-selection"><b>' + esc(focusedCall('board').title) + '</b><p>' + esc(focusedCall('board').target) + '</p>' +
    '<div>' + flag(statusAt(calls.indexOf(focusedCall('board')))) + ' <span>' + esc(focusedCall('board').duration) + '</span></div></div>';
}
function renderConsole() {
  const visible = calls.filter((_, i) => statusAt(i) !== 'queued');
  return '<div class="console-bar"><span><span class="console-light"></span> session / 038</span><span>stdout <b>●</b> trace</span></div>' +
    '<div class="console-output" aria-label="Dòng tool log giả lập">' +
    '<div class="console-welcome"># agent run — tool execution trace<br># Homegrowh Harness / simulated stream<br><br></div>' +
    (visible.length ? visible.map((call) => {
      const i = calls.indexOf(call), s = statusAt(i);
      const output = s === 'running' ? 'awaiting result …' : call.output;
      return '<button type="button" ' + selectable(call, 'console', 'console-block') + '>' +
        '<span class="console-line"><span class="console-index">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="console-time">' + esc(call.time.slice(-8)) + '</span><span class="console-sign ' + s + '">›</span><strong>' + esc(call.tool) + '</strong></span>' +
        '<span class="console-cmd">$ ' + esc(call.target) + '</span>' +
        '<span class="console-res ' + s + '">' + esc(output) + '</span></button>';
    }).join('') : '<div class="console-welcome">$ awaiting next tool_call …</div>') +
    '<div class="console-caret">▌</div></div>';
}
function renderTree() {
  const chosen = focusedCall('tree');
  const phases = ['Khảo sát', 'Thay đổi', 'Kiểm thử'];
  return '<div class="tree-location"><span class="tree-folders">⌑</span> run_038 <span>/</span> tools</div>' +
    '<div class="tree-root">⌄ <span class="tree-root-icon">▧</span> workspace / agent-run <small>' + calls.length + '</small></div>' +
    '<div class="tree-nodes">' + phases.map((phase) => {
      const items = calls.filter((call) => call.phase === phase);
      const expanded = expandedPhases.has(phase);
      return '<div class="tree-phase"><button type="button" class="phase-header" data-phase="' + esc(phase) + '" aria-expanded="' + expanded + '">' +
        '<span>' + (expanded ? '⌄' : '›') + '</span><span class="phase-icon">▣</span><strong>' + esc(phase) + '</strong><small>' + items.length + '</small></button>' +
        (expanded ? '<div class="tree-children">' + items.map((call) => {
          const s = statusAt(calls.indexOf(call));
          return '<button type="button" ' + selectable(call, 'tree', 'tree-leaf') + '>' +
            mark(call) + '<span>' + esc(call.title) + '</span>' + tinyStatus(s) + '</button>';
        }).join('') + '</div>' : '') + '</div>';
    }).join('') + '</div>' +
    '<div class="tree-preview"><div class="preview-header"><span>Selected output</span>' + flag(statusAt(calls.indexOf(chosen))) + '</div>' +
    '<strong>' + esc(chosen.tool) + '</strong><code>' + esc(chosen.target) + '</code>' +
    '<pre>' + esc(statusAt(calls.indexOf(chosen)) === 'queued' ? 'Waiting for tool…' : statusAt(calls.indexOf(chosen)) === 'running' ? 'Executing…' : chosen.output) + '</pre></div>';
}
function renderInspector() {
  const chosen = focusedCall('inspector');
  const s = statusAt(calls.indexOf(chosen));
  return '<div class="inspector-layout"><div class="inspector-list"><div class="inspector-list-head">Tool history <b>' + calls.length + '</b></div>' +
    calls.map((call, i) => {
      const state = statusAt(i);
      return '<button type="button" ' + selectable(call, 'inspector', 'inspector-option') + '>' +
        '<span class="inspector-option-title">' + esc(call.tool) + '</span><span>' + esc(call.id.toUpperCase()) + '</span>' + tinyStatus(state) + '</button>';
    }).join('') + '</div>' +
    '<div class="inspector-detail"><div class="inspector-overline">Tool details <span>' + esc(chosen.id.toUpperCase()) + '</span></div>' +
    '<h3>' + esc(chosen.title) + '</h3><p>' + esc(chosen.detail) + '</p>' +
    '<div class="inspector-state">' + flag(s) + '<span>' + esc(chosen.duration) + '</span></div>' +
    payload(chosen, true) + '</div></div>';
}
function panelBody(key) {
  return ({ stack: renderStack, timeline: renderTimeline, board: renderBoard, console: renderConsole, tree: renderTree, inspector: renderInspector })[key]();
}
function panelHtml(direction) {
  const percent = Math.round(frame / maxFrame * 100);
  return '<article class="panel variant-' + direction.key + '" data-variant="' + direction.key + '" aria-label="Thiết kế ' + esc(direction.title) + '">' +
    '<div class="panel-identity"><div class="panel-number">' + direction.number + '<span>/ 06</span></div><div class="panel-id-text"><h3>' + direction.title + '</h3><span>' + direction.subtitle + '</span></div><span class="panel-skill" title="Design direction từ skill">' + direction.skill + '</span></div>' +
    '<div class="panel-workspace"><div class="workspace-toolbar"><span class="workspace-label">TOOL GROUP <span>·</span> RUN #038</span><span class="workspace-count">' + count('done') + '/' + calls.length + '</span></div>' +
    '<div class="variant-content">' + panelBody(direction.key) + '</div><div class="workspace-progress" aria-hidden="true"><i style="width:' + percent + '%"></i></div></div>' +
    '<div class="panel-comment"><p>' + direction.desc + '</p><span>View pattern / ' + direction.number + '</span></div></article>';
}
function render() {
  const focused = document.activeElement;
  const id = focused?.getAttribute('data-select');
  const variant = focused?.getAttribute('data-variant');
  const phase = focused?.getAttribute('data-phase');
  panels.innerHTML = directions.map(panelHtml).join('');
  if (id && variant) panels.querySelector('[data-select="' + id + '"][data-variant="' + variant + '"]')?.focus({ preventScroll: true });
  if (phase) panels.querySelector('[data-phase="' + phase + '"]')?.focus({ preventScroll: true });
  playButton.textContent = playing ? 'Ⅱ Tạm dừng' : frame === maxFrame ? '↺ Chạy lại' : '▶ Chạy mô phỏng';
  slider.value = String(frame);
  frameLabel.textContent = String(frame).padStart(2, '0') + ' / ' + maxFrame;
  const activeIndex = Math.floor((frame - 1) / 2);
  runtimeState.textContent = frame === 0 ? 'Sẵn sàng · 8 tool calls' : frame === maxFrame ? 'Đã chạy xong · 1 lỗi được khắc phục' :
    (playing ? 'Đang phát' : 'Tạm dừng') + ' · ' + (frame % 2 ? 'gọi ' : 'xong ') + (calls[Math.max(0, activeIndex)]?.tool ?? 'tool');
  nextButton.disabled = frame >= maxFrame;
}
function stop() {
  playing = false;
  if (intervalId) clearInterval(intervalId);
  intervalId = undefined;
}
function tick() {
  if (frame < maxFrame) frame++;
  if (frame >= maxFrame) stop();
  render();
}
function play() {
  if (playing) { stop(); render(); return; }
  if (frame >= maxFrame) frame = 0;
  playing = true;
  intervalId = setInterval(tick, Number(speed.value));
  render();
}
playButton.addEventListener('click', play);
nextButton.addEventListener('click', () => { stop(); tick(); });
resetButton.addEventListener('click', () => { stop(); frame = 0; perPanelSelection.clear(); render(); });
slider.addEventListener('input', () => { stop(); frame = Number(slider.value); render(); });
speed.addEventListener('change', () => { if (playing) { clearInterval(intervalId); intervalId = setInterval(tick, Number(speed.value)); } });
panels.addEventListener('click', (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.select) {
    perPanelSelection.set(target.dataset.variant, target.dataset.select);
    render();
  } else if (target.dataset.phase) {
    const name = target.dataset.phase;
    expandedPhases.has(name) ? expandedPhases.delete(name) : expandedPhases.add(name);
    render();
  }
});
document.addEventListener('keydown', (event) => {
  if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(document.activeElement?.tagName)) return;
  if (event.code === 'Space') { event.preventDefault(); play(); }
  if (event.code === 'ArrowRight') { event.preventDefault(); stop(); tick(); }
  if (event.code === 'Home') { event.preventDefault(); stop(); frame = 0; render(); }
});
render();
