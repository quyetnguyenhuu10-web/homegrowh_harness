/** Self-contained wire Result contract. The runtime's canonical error
 * normalizer is supplied via a required host ErrorPort; this structural
 * envelope is the same six fields serialized over the Plugin Service pipe. */
export type HHError = {
    source: string;
    operation: string;
    type: string;
    message: string;
    data: unknown[];
    causes: HHError[];
};

export type PluginLoaderOperation = "manifest_read" | "manifest_parse" | "manifest_validate" | "module_resolve" | "module_import" | "module_validate" | "schema_compile" | "register" | "directory_read" | "api_resolve" | "argument_map" | "input_validate" | "invoke" | "output_validate";

export type Result<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };

// Compatibility names refer to the same universal schema.
export type PluginLoaderError = HHError;
export type PluginResult<T> = Result<T>;

export type PluginErrorSource = {
    readonly error: HHError | null;
};

export type PluginErrorInput = {
    result: PluginErrorSource;
};
