/**
 * A capability supplied by the host that owns canonical HHError normalization.
 * Plugin only describes the port: it does not depend on, wrap, or duplicate the
 * implementation in another repository library.
 */
import type { HHError } from "./result.contract.js";

export type ErrorContext = {
    source: string;
    operation: string;
    data?: unknown[];
};

export type ErrorPort = Readonly<{
    normalize_error: (value: unknown, context: ErrorContext) => HHError;
    is_hh_error: (value: unknown) => value is HHError;
}>;
