/**
 * Canonical authored process-neutral HHError implementation.
 * This module has no Host, Session, Plugin, UI or platform dependencies.
 * Plugin Loader and Host both import these exact functions; do not clone them.
 */
export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};
export type ErrorContext = {
    source: string;
    operation: string;
    data?: unknown[];
};
/** Preserve non-JSON values with explicit types instead of dropping/coercing them. */
export declare function encodeValue(value: unknown, references?: WeakMap<object, string>, location?: string): unknown;
/** Only the fixed six-field envelope is HHError; arbitrary data remains open. */
export declare function is_hh_error(value: unknown): value is HHError;
/** Normalize at the boundary. Existing HHError is forwarded by reference. */
export declare function normalize_error(value: unknown, context: ErrorContext): HHError;
