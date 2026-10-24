import { resolve } from "node:path"

/** A conversation is not the owner of an extension's mounted panel.
 * Repository-scoped panels survive navigation within the same repository;
 * model setup panels do not depend on any conversation or repository.
 */
export function canReuseExtensionPanel(
  mounted: { extensionId: string; repositoryPath: string } | null,
  extension: { id: string; capability: string },
  repositoryPath?: string,
): boolean {
  if (!mounted || mounted.extensionId !== extension.id) return false
  if (extension.capability === "models.register") return true
  if (repositoryPath === undefined) return false
  const previous = resolve(mounted.repositoryPath)
  const next = resolve(repositoryPath)
  return process.platform === "win32"
    ? previous.toLowerCase() === next.toLowerCase()
    : previous === next
}
