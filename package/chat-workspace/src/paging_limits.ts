/** Chat viewport keeps two overlapping pages so older/newer navigation can
 * preserve the user's scroll anchor while mounting no more than 240 rows.
 * These limits apply to the UI window, not to unacknowledged Session events. */
export const PAGE_SIZE = 120
export const MAX_RENDER_ROWS = PAGE_SIZE * 2
