/** One checkbox toggles precisely one read-only directory; other choices retain order. */
export function toggleReadOnlyFolder(current: readonly string[], path: string): string[] {
  const selected = current.some(value => value.toLowerCase() === path.toLowerCase())
  return selected ? current.filter(value => value.toLowerCase() !== path.toLowerCase())
    : [...current, path]
}
