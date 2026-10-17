// Wire-format numeric predicate shared by independent command and event parsers.
// No session state, transport, policy or other leaf dependency belongs here.
export type UInt64 = number | bigint;

const maxUInt64 = (1n << 64n) - 1n;

export function isUInt64(value: unknown): value is UInt64 {
    return (typeof value === "bigint" && value >= 0n && value <= maxUInt64)
        || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
