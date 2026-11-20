import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"
import type { Accounts as AccountsShape, Result as ResultShape } from "./protocol.contract.js"

/** Data-only contract of the instance-scoped panel HTTP boundary; no backend imports. */
export type Result<T> = ResultShape<T, HHError>
export type Accounts = AccountsShape<HHError>
export type { Account, QuotaWindow, QuotaPeriod, ResetCredit, ResetDetails, Usage } from "./protocol.contract.js"
