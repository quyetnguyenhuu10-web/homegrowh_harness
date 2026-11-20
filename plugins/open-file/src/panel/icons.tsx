export function PanelIcon({ name, size = 15 }: { name: "file" | "search" | "refresh" | "panel-left-close" | "panel-left-open"; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "search" ? <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></> :
      name === "refresh" ? <><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 18 17"/></> :
      // Lucide PanelLeftClose / PanelLeftOpen: left-side divider, unlike the Host's right panel icon.
      name === "panel-left-close" || name === "panel-left-open" ? <>
        <rect width="18" height="18" x="3" y="3" rx="2"/>
        <path d="M9 3v18"/>
        {name === "panel-left-close" ? <path d="m16 15-3-3 3-3"/> : <path d="m14 9 3 3-3 3"/>}
      </> :
        <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></>}
  </svg>
}
