/** The transport's data-only shapes. Error representation is supplied by the
 * boundary that owns canonical HHError, not imported from its runtime module. */
export type Result<T, E> = { value: T; error: null } | { value: null; error: E }
export type Account = { id: string; label: string; selected: boolean; hasCredentials: boolean; expiresAt: number | null }
export type Accounts<E> = { accounts: Account[]; selectedAccountId: string | null; running: boolean;
  verified: boolean; ownedByPanel: boolean; authorizationSynced?: boolean; reason?: string | null; errors?: E[] }
export type QuotaWindow = { usedPercent: number; remainingPercent: number; resetsAt: number | null }
export type QuotaPeriod = QuotaWindow & { durationSeconds: number }
export type ResetCredit = { id: string; title: string; expiresAt: string | null }
export type ResetDetails = { availableCount: number; credits: ResetCredit[]; requestId: string }
export type Usage = { fetchedAt: number; plan: string | null; limitReached: boolean;
  fiveHour: QuotaWindow | null; weekly: QuotaWindow | null; windows?: QuotaPeriod[]; resetAvailableCount?: number }
