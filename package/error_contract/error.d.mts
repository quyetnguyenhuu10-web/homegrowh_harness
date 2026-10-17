/** Shared six-field error contract for every process. */
export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};

export type ErrorContext = { source: string; operation: string; data?: unknown[] };
export declare function encodeValue(
    value: unknown, references?: WeakMap<object, string>, location?: string,
): unknown;
/** Exact envelope check, including recursive causes. */
export declare function is_hh_error(value: unknown): value is HHError;
/** Preserve existing HHError by reference and normalize native causes. */
export declare function normalize_error(value: unknown, context: ErrorContext): HHError;
