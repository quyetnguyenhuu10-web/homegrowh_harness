import {useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import type {VendorTabBridge, VendorTabMount, VendorTabValue, VendorChatTab, MountedVendorTabs, VendorTabPresentation, VendorTabIntent, VendorTabLease} from './bridge.contract.js';
import chatIcon from './icons/CalendarChat24Regular.svg';
import accountIcon from './icons/AccountCircleFill.svg';
import navigationIcon from './icons/Navigation16Filled.svg';
import codexIcon from './icons/codex.svg';
import antigravityIcon from './icons/antigravity.svg';
import './vendor_tabs.css';
import './conversation_canvas.css';

// The original supplied SVG assets are bundled, not converted into PNGs or
// passed to an <img>. The URI is only an IPC-safe transport for the native
// guest; the actual button always owns a real inline SVG DOM element.
const svgUrl = (url: string) => url.startsWith('data:image/svg+xml,')
  ? 'data:image/svg+xml,' + encodeURIComponent(decodeURIComponent(
    url.slice('data:image/svg+xml,'.length))) : url;

function InlineVendorSvg({source}: {source: string}) {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const holder = element.current;
    if (!holder) return;
    holder.replaceChildren();
    if (!source.startsWith('data:image/svg+xml,')) return;
    try {
      const markup = decodeURIComponent(source.slice('data:image/svg+xml,'.length));
      const vector = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
      if (vector.localName !== 'svg'
        || vector.namespaceURI !== 'http://www.w3.org/2000/svg') return;
      vector.setAttribute('aria-hidden', 'true');
      vector.setAttribute('focusable', 'false');
      holder.append(document.importNode(vector, true));
    } catch { /* Keep the button interactive even if an asset is invalid. */ }
  }, [source]);
  return <span className="hh-vendor-pill__vector" ref={element} aria-hidden="true"/>;
}


const DOTS = Array.from({length: 12}, (_, index) => ({
  x: 16 + 13.4 * Math.sin(index * Math.PI / 6),
  y: 16 - 13.4 * Math.cos(index * Math.PI / 6),
}));
function AccountIcon({source, indicator}: {source: string;
  indicator?: import('./bridge.contract.js').VendorAccountIndicator}) {
  if (!indicator) return <InlineVendorSvg source={source}/>;
  const quota = indicator.quota ?? [];
  return <span className="hh-vendor-account-indicator" aria-hidden="true">
    {indicator.status === 'loading' ? <>
      {indicator.initial ? <span className="hh-vendor-account-indicator__avatar">{indicator.initial.charAt(0)}</span> : <InlineVendorSvg source={source}/>}
      <svg className="hh-vendor-account-indicator__dots" viewBox="0 0 32 32">
        {DOTS.map((dot, index) => <circle key={index} cx={dot.x} cy={dot.y} r="1.2"
          style={{animationDelay: `${index * -0.085}s`}} />)}
      </svg>
    </> : <>
      {quota.length > 0 && <svg className="hh-vendor-account-indicator__ring" viewBox="0 0 32 32">
        {quota.length === 1 ? <>
          <circle className="hh-vendor-account-indicator__track" cx="16" cy="16" r="13.4"/>
          <circle className="hh-vendor-account-indicator__progress hh-vendor-account-indicator__progress--first"
            cx="16" cy="16" r="13.4" pathLength="100"
            strokeDasharray={`${quota[0]!.remainingPercent} 100`}
            transform="rotate(-90 16 16)"/>
        </> : <>
          <path className="hh-vendor-account-indicator__track" d="M 4.8 9.014 A 13.2 13.2 0 0 1 27.2 9.014"/>
          <path className="hh-vendor-account-indicator__track" d="M 28.9 13.2 A 13.2 13.2 0 1 1 3.1 13.2"/>
          <path className="hh-vendor-account-indicator__progress hh-vendor-account-indicator__progress--first"
            d="M 4.8 9.014 A 13.2 13.2 0 0 1 27.2 9.014" pathLength="100"
            strokeDasharray={`${quota[0]!.remainingPercent} 100`}/>
          <path className="hh-vendor-account-indicator__progress hh-vendor-account-indicator__progress--second"
            d="M 28.9 13.2 A 13.2 13.2 0 1 1 3.1 13.2" pathLength="100"
            strokeDasharray={`${quota[1]!.remainingPercent} 100`}/>
        </>}
      </svg>}
      <span className="hh-vendor-account-indicator__avatar">{indicator.initial?.charAt(0) || '?'}</span>
      {quota.map((entry, index) => <span key={index}
        className={`hh-vendor-account-indicator__hit hh-vendor-account-indicator__hit--${quota.length === 1 ? 'full' : index === 0 ? 'first' : 'second'}`}
        data-quota-tooltip={`${entry.label}: ${Math.round(entry.remainingPercent)}% còn lại`}/>)}
    </>}
  </span>;
}

const fixedLabels: ReadonlyArray<{value: VendorTabValue; label: string; icon: string}> = [
  {value: 'accounts', label: 'Quản lý tài khoản', icon: svgUrl(accountIcon)},
  {value: 'navigation', label: 'Điều hướng hội thoại', icon: svgUrl(navigationIcon)},
];

type Position = {x: number; y: number};
type Drag = {pointerId: number; capture: HTMLElement; startX: number; startY: number; x: number; y: number; moved: boolean};

/** An icon-only, movable pill. The native Chat Workspace guest is NOT a React
 * child: switching tabs keeps its Session, buffer and WebContentsView alive.
 * The explicit UI lease renders the same controls inside the native guest. */
function VendorTabs({value, label, extensionId, onChange, onAccountDoubleClick,
  accountIndicator, nativeUI, chats}: VendorTabMount) {
  const labels: ReadonlyArray<{value: VendorTabValue; label: string; icon: string}> = [
    ...chats.map(chat => ({value: `chat:${chat.id}` as VendorTabValue,
      label: chat.title || 'Hội thoại', icon: svgUrl(chatIcon)})),
    ...fixedLabels,
  ];
  const vendor = extensionId ?? (label.toLowerCase().includes('antigravity') ? 'antigravity' : 'codex-gateway');
  const brandIcon = svgUrl(vendor === 'antigravity' ? antigravityIcon : codexIcon);
  const [expanded, setExpanded] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const ignoreClick = useRef(false);
  // A collapsed account double-click first expands the pill immediately.
  // Its second click acts on the account without collapsing the brand again.
  const collapsedBrandFirstClickAt = useRef(0);
  const accountClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (accountClickTimer.current) clearTimeout(accountClickTimer.current); }, []);
  const defaultRightPending = useRef(false);
  const storageKey = `hh.vendorPill.position.${vendor}`;

  const clamp = (point: Position): Position => {
    const root = surface.current, element = pill.current;
    if (!root || !element) return point;
    // A retained extension is temporarily 0×0 when Host parks/hides its tab.
    // Do not destroy the last position: this was moving the pill to (0,0)
    // after switching back, leaving it underneath the native chat surface.
    const width = root.clientWidth, height = root.clientHeight;
    return {
      x: width > 0 ? Math.max(0, Math.min(point.x, Math.max(0, width - element.offsetWidth)))
        : Math.max(0, point.x),
      y: height > 0 ? Math.max(0, Math.min(point.y, Math.max(0, height - element.offsetHeight)))
        : Math.max(0, point.y),
    };
  };

  useLayoutEffect(() => {
    const root = surface.current;
    if (!root) return;
    let stored: Position | null = null;
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (raw) {
        const value = JSON.parse(raw) as Position;
        if (Number.isFinite(value.x) && Number.isFinite(value.y)) stored = value;
      }
    } catch { /* Storage may be disabled in sandboxed extension pages. */ }
    // If mounted while hidden, delay the default right-edge placement until
    // ResizeObserver sees real bounds. A stored, user-dragged position wins.
    defaultRightPending.current = !stored && root.clientWidth === 0;
    setPosition(clamp(stored ?? {x: root.clientWidth > 0 ? root.clientWidth - 58 : 10, y: 10}));
    const resize = typeof ResizeObserver === 'undefined' ? null
      : new ResizeObserver(() => setPosition(current => {
        if (!current) return current;
        if (defaultRightPending.current && root.clientWidth > 0) {
          defaultRightPending.current = false;
          return clamp({x: root.clientWidth - 58, y: current.y});
        }
        return clamp(current);
      }));
    resize?.observe(root);
    return () => resize?.disconnect();
  }, [storageKey]);

  useLayoutEffect(() => {
    if (position) setPosition(current => current && clamp(current));
  }, [expanded]);

  const lease = useRef<VendorTabLease | null>(null);
  const actionHandler = useRef<(intent: VendorTabIntent) => void>(() => {});
  actionHandler.current = intent => {
    if (intent.action === 'toggle') setExpanded(current => !current);
    else if (intent.action === 'account-double-click') onAccountDoubleClick?.();
    else if (intent.action === 'select' && labels.some(tab => tab.value === intent.value)) {
      if (intent.value !== value) onChange(intent.value as VendorTabValue);
    } else if (intent.action === 'move') {
      const next = clamp({x: intent.x, y: intent.y});
      setPosition(next);
      try { window.sessionStorage.setItem(storageKey, JSON.stringify(next)); }
      catch { /* The mounted presentation keeps the position. */ }
    }
  };
  const props: VendorTabPresentation = { label, value, expanded, x: position?.x ?? 10, y: position?.y ?? 10,
    brandIcon, items: labels.map(tab => ({id: tab.value, label: tab.label, icon: tab.icon,
      ...(tab.value === 'accounts' && accountIndicator ? {indicator: accountIndicator} : {})})) };
  // Register the UI explicitly, independent of native surface readiness. The
  // scoped Host buffer replays it to this vendor's future/remounted surfaces.
  useEffect(() => {
    if (!nativeUI) return;
    const handle = nativeUI(props, intent => actionHandler.current(intent));
    lease.current = handle;
    return () => { lease.current = null; handle.dispose(); };
  }, [nativeUI]);
  useEffect(() => { lease.current?.update(props); },
    [nativeUI, label, value, expanded, chats, accountIndicator, position?.x, position?.y]);

  const storePosition = (next: Position) => {
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(next)); }
    catch { /* Position is still retained while this extension is mounted. */ }
  };
  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !position) return;
    ignoreClick.current = false;
    // Capture on the originating button, not the whole pill. Capturing on the
    // pill retargets pointerup/click away from the button in Chromium, making
    // a genuine mouse click unable to expand or select a tab.
    const capture = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>('button') ?? event.currentTarget
      : event.currentTarget;
    drag.current = {pointerId: event.pointerId, capture,
      startX: event.clientX, startY: event.clientY,
      x: position.x, y: position.y, moved: false};
    capture.setPointerCapture(event.pointerId);
  };
  const pointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.moved && Math.hypot(event.clientX-current.startX, event.clientY-current.startY) < 5) return;
    current.moved = true;
    ignoreClick.current = true;
    const next = clamp({x: current.x + event.clientX - current.startX,
      y: current.y + event.clientY - current.startY});
    setPosition(next);
  };
  const pointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    if (current.moved && position) storePosition(clamp(position));
    if (current.capture.hasPointerCapture(event.pointerId))
      current.capture.releasePointerCapture(event.pointerId);
  };
  const click = (event: ReactMouseEvent<HTMLButtonElement>, action: () => void) => {
    const suppress = ignoreClick.current && event.detail > 0;
    ignoreClick.current = false;
    if (suppress) return;
    action();
  };
  const clickTab = (event: ReactMouseEvent<HTMLButtonElement>, next: VendorTabValue) => {
    click(event, () => {
      collapsedBrandFirstClickAt.current = 0;
      if (next !== 'accounts' || event.detail === 0) {
        if (next !== value) onChange(next);
      } else if (accountClickTimer.current) {
        clearTimeout(accountClickTimer.current);
        accountClickTimer.current = null;
        onAccountDoubleClick?.();
      } else {
        accountClickTimer.current = setTimeout(() => {
          accountClickTimer.current = null;
          if (next !== value) onChange(next);
        }, 500);
      }
    });
  };
  const keyNav = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const index = labels.findIndex(tab => tab.value === value);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? labels.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + labels.length) % labels.length;
    const target = labels[next]!;
    onChange(target.value);
    surface.current?.querySelector<HTMLButtonElement>(`[data-tab-value="${target.value}"]`)?.focus();
  };
  const tooltipSide = position && position.x < 115 ? 'right' : 'left';
  return <div className="hh-vendor-pill-surface" ref={surface}>
    {position && <div className="hh-vendor-pill" ref={pill} data-expanded={expanded}
      data-vendor={vendor} data-tooltip-side={tooltipSide}
      style={{left:position.x, top:position.y}}
      onPointerDown={pointerDown} onPointerMove={pointerMove}
      onPointerUp={pointerEnd} onPointerCancel={pointerEnd}>
      <button type="button" className="hh-vendor-pill__brand"
        data-tooltip={expanded ? 'Thu gọn' : accountIndicator?.status === 'connected' ? undefined : 'Mở rộng'}
        aria-label={expanded ? 'Thu gọn thanh tiện ích' : 'Mở rộng thanh tiện ích'}
        aria-expanded={expanded}
        onClick={event => click(event, () => {
          const now = Date.now();
          if (collapsedBrandFirstClickAt.current > 0
            && now - collapsedBrandFirstClickAt.current <= 500) {
            collapsedBrandFirstClickAt.current = 0;
            onAccountDoubleClick?.();
            return;
          }
          collapsedBrandFirstClickAt.current = !expanded && event.detail > 0 ? now : 0;
          setExpanded(current => !current);
        })}>
        {expanded ? <InlineVendorSvg source={brandIcon}/>
          : <AccountIcon source={svgUrl(accountIcon)} indicator={accountIndicator}/>}
      </button>
      {expanded && <div className="hh-vendor-pill__tabs" role="tablist"
        aria-label={label} aria-orientation="vertical" onKeyDown={keyNav}>
        {labels.map(tab => <div className="hh-vendor-pill__tab-entry" key={tab.value}>
          <button type="button" role="tab" data-tab-value={tab.value}
            data-tooltip={tab.value==='accounts' && accountIndicator?.status==='connected' ? undefined : tab.label}
            aria-label={tab.label} aria-selected={value===tab.value}
            tabIndex={value===tab.value ? 0 : -1}
            onClick={event => clickTab(event, tab.value)}>
            <AccountIcon source={tab.icon}
              indicator={tab.value==='accounts' ? accountIndicator : undefined}/>
          </button>
        </div>)}
      </div>}
    </div>}
  </div>;
}

function mount(target: HTMLElement, options: VendorTabMount): MountedVendorTabs {
  let disposed = false;
  let value = options.value;
  let chats: readonly VendorChatTab[] = options.chats;
  let accountIndicator = options.accountIndicator;
  const root: Root = createRoot(target);
  const render = () => root.render(<VendorTabs {...options} value={value} chats={chats}
    accountIndicator={accountIndicator}
    onChange={next => {
      if (disposed || next === value) return;
      options.onChange(next);
      if (!disposed && value !== next) { value = next; render(); }
    }}/>);
  render();
  return {
    setValue(next) { if (!disposed && value !== next) {value=next;render();} },
    setState(next, updated) {
      if (disposed) return;
      value = next; chats = updated; render();
    },
    setAccountIndicator(next) {
      if (!disposed && JSON.stringify(accountIndicator) !== JSON.stringify(next)) {
        accountIndicator=next;render();
      }
    },
    dispose() { if (!disposed) {disposed=true;root.unmount();} },
  };
}

window.hhVendorAstryxTabList = {mount} satisfies VendorTabBridge;
