// Wire-format numeric predicate shared by independent command and event parsers.
// No session state, transport, policy or other leaf dependency belongs here.
// @shared-leaf-reason: Command and event decoders independently validate the same uint64 wire invariant before creating typed values; this is a stateless numeric predicate.
// @shared-leaf-alternatives: Public sequencing would leave directly callable parsers without input validation; moving the predicate into either parser would introduce leaf-to-leaf coupling or duplicate the wire invariant.

import type { UInt64 } from "./uint64.contract.js";
export type { UInt64 } from "./uint64.contract.js";

const maxUInt64 = (1n << 64n) - 1n;

export function isUInt64(value: unknown): value is UInt64 {
    return (typeof value === "bigint" && value >= 0n && value <= maxUInt64)
        || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
