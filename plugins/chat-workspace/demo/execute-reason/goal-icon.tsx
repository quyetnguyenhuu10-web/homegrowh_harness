/** Lucide Goal icon (ISC). Source: https://lucide.dev/icons/goal
 * Kept local to this presentation-only demo: goal is not a published
 * @hh/chat-ui-react IconName and does not belong to any native tool.
 *
 * viewBox 0 0 24 24, stroke-width 2. The visible vertical ink bounds
 * are y=1 (flag top at y=2 minus stroke radius 1) and y=23
 * (outer target arc bottom at y=22 plus stroke radius 1).
 */
export function GoalIcon() {
  return <svg xmlns="http://www.w3.org/2000/svg"
    width={18} height={18} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 13V2l8 4-8 4"/>
    <path d="M20.561 10.222a9 9 0 1 1-12.55-5.29"/>
    <path d="M8.002 9.997a5 5 0 1 0 8.9 2.02"/>
  </svg>
}
