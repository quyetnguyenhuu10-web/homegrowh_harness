/** Lucide Goal icon (ISC). Source: https://lucide.dev/icons/goal
 * Kept local to this presentation-only demo: goal is not a published
 * @hh/chat-ui-react IconName and does not belong to any native tool.
 *
 * viewBox 0 0 24 24, stroke-width 2. The visible vertical ink bounds
 * are y=1 (flag top at y=2 minus stroke radius 1) and y=23
 * (outer target arc bottom at y=22 plus stroke radius 1).
 */
/** Demo-only wind movement: the pole and two Goal rings stay perfectly still;
 * only the cloth's Bézier control points move. SVG box is always fixed. */
export function GoalIcon({ animated = false, size = 18 }: {
  animated?: boolean; size?: number
} = {}) {
  return <svg xmlns="http://www.w3.org/2000/svg"
    width={size} height={size} viewBox="0 0 24 24"
    data-goal-motion={animated ? "wind" : "static"}
    className={animated ? "goal-flag goal-flag--animated" : "goal-flag"}
    fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {animated ? <>
      <path className="goal-flag__pole" d="M12 13V2"/>
      <path className="goal-flag__fabric"
        d="M12 2 C14.6 3.1 17.3 4.7 20 6 C17.3 7.3 14.6 8.9 12 10"/>
    </> : <path d="M12 13V2l8 4-8 4"/>}
    <path d="M20.561 10.222a9 9 0 1 1-12.55-5.29"/>
    <path d="M8.002 9.997a5 5 0 1 0 8.9 2.02"/>
  </svg>
}
