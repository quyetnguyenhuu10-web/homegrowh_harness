// @shared-leaf-reason: Independent Loader operations need the same discriminated success/failure result shape, including exact value and error reference identity across synchronous and asynchronous paths.
// @shared-leaf-alternatives: Constructing these envelopes separately in every Loader branch would repeat the contract and risk inconsistent null/error handling; a public dispatcher cannot construct a failure before the local operation returns.
export function success<T>(value: T): { value: T; error: null } {
    return { value, error: null };
}

export function failure<TError>(error: TError): { value: null; error: TError } {
    return { value: null, error };
}
