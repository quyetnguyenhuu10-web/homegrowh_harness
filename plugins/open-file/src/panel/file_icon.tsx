import { useEffect, useState } from "react"
/** The owning Public renderer supplies a shared lazy icon port; the leaf only paints. */
export function FileIcon({ name, directory = false, expanded = false, onError, loadIcons }: {
  name: string; directory?: boolean; expanded?: boolean; onError(cause: unknown): void;
  loadIcons(): Promise<(name: string, directory: boolean, expanded: boolean) => string>
}) {
  const [src, setSrc] = useState<string | undefined>()
  useEffect(() => {
    let active = true
    void loadIcons().then(resolve => {
      if (active) setSrc(resolve(name, directory, expanded))
    }).catch(cause => { if (active) onError(cause) })
    return () => { active = false }
  }, [name, directory, expanded, onError, loadIcons])
  return <img className="of-entry-icon" src={src} alt="" aria-hidden="true" draggable={false}/>
}
