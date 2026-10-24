export function ConversationNavigationToggle({ visible, onToggle }: { visible: boolean; onToggle(): void }) {
  const label = visible ? "Ẩn thanh điều hướng hội thoại" : "Hiện thanh điều hướng hội thoại"
  return <button type="button" className="hh-titlebar-navigation-toggle" aria-label={label}
    title={label} aria-pressed={visible} onClick={onToggle}>
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 3h4v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" fill="currentColor" stroke="none"/>
      <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>
    </svg>
  </button>
}
