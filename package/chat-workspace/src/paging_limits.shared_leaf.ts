// @shared-leaf-reason: The independent renderer viewport and durable history paging
// adapters must use exactly the same immutable two-page row budget without
// importing each other's source or duplicating scroll/DB window policy.
// @shared-leaf-alternatives: Keeping these constants in a private paging leaf
// makes the UI leaf depend on backend-owned implementation; duplicating them
// would allow renderer and history cursors to disagree about mounted row count.
/** Chat viewport keeps two overlapping pages so older/newer navigation can
 * preserve the user's scroll anchor while mounting no more than 240 rows.
 * These limits apply to the UI window, not to unacknowledged Session events. */
export const PAGE_SIZE = 120
export const MAX_RENDER_ROWS = PAGE_SIZE * 2
