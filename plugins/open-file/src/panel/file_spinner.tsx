/** Keep this ONE DOM node mounted through file fetch and renderer initialization.
 * Hiding it must not restart its compositor animation. */
export function FileSpinner({ active = true }: { active?: boolean }) {
  return <div className="of-file-loading" data-active={active} role="status"
    aria-label="Đang tải…" aria-busy={active} aria-hidden={!active}>
    <span className="of-file-spinner" aria-hidden="true"/>
  </div>
}
