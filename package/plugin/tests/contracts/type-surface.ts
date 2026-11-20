import type { HHError, Result, PluginResult, PluginLoadAllResult, ErrorContext } from "../../src/index.js";
import type { Result as ContractResult, PluginErrorInput } from "../../src/result.contract.js";
import type { Result as LegacyResult, PluginErrorInput as LegacyErrorInput } from "../../src/result.js";
import type { ServiceResult, ServiceResponse, ServiceReady } from "../../src/protocol.contract.js";
import type { ServiceResult as LegacyServiceResult, ServiceResponse as LegacyServiceResponse,
    ServiceReady as LegacyServiceReady } from "../../src/protocol.js";
import type { PluginLoadAllResult as LegacyLoadAllResult } from "../../src/loader/registry.js";
import type { PluginLoadAllResult as ContractLoadAllResult } from "../../src/loader.contract.js";
import type { Result as PublicResult, PluginLoadAllResult as PublicLoadAllResult } from "@hh/plugin";
import type { ServiceResponse as PublicServiceResponse } from "@hh/plugin/protocol";
import type { PluginHandle } from "../../src/plugin.js";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
export type Compatibility = [
    Assert<Equal<Result<string>, ContractResult<string>>>,
    Assert<Equal<LegacyResult<string>, PluginResult<string>>>,
    Assert<Equal<LegacyErrorInput, PluginErrorInput>>,
    Assert<Equal<LegacyServiceResult<string>, ServiceResult<string>>>,
    Assert<Equal<LegacyServiceResponse, ServiceResponse>>,
    Assert<Equal<LegacyServiceReady, ServiceReady>>,
    Assert<Equal<LegacyLoadAllResult, PluginLoadAllResult>>,
    Assert<Equal<ContractLoadAllResult, PluginLoadAllResult>>,
    Assert<Equal<PublicResult<string>, ContractResult<string>>>,
    Assert<Equal<PublicLoadAllResult, PluginLoadAllResult>>,
    Assert<Equal<PublicServiceResponse, ServiceResponse>>,
];

declare const original: HHError;
const ok: ContractResult<string> = { value: "ok", error: null };
const failed: ContractResult<string> = { value: null, error: original };
const plugin: PluginResult<string> = failed;
const service: ServiceResult<string> = plugin;
const reply: ServiceResponse = { id: "request-1", result: service };
const ready: ServiceReady = { type: "ready", ok: false, error: original };
const context: ErrorContext = { source: "plugin_loader", operation: "invoke" };
const loaded: PluginLoadAllResult = { plugins: [] as PluginHandle[], error: original };
export { ok, failed, reply, ready, context, loaded };

// @ts-expect-error A meaningful success value cannot coexist with an error.
const both: ContractResult<string> = { value: "not success", error: original };
// @ts-expect-error Missing failure error is not a Result.
const missing: ContractResult<string> = { value: null };
// @ts-expect-error The original six-field error must retain causes as an array.
const malformed: HHError = { source: "native", operation: "read", type: "io_error", message: "failed", data: [], causes: "flattened" };
// @ts-expect-error Service ready failure must carry the original error.
const malformedReady: ServiceReady = { type: "ready", ok: false };
export { both, missing, malformed, malformedReady };
