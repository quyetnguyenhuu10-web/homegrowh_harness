import {failure, makeError, normalizeError, success, isHHError} from "./error.shared_leaf.js";
import {createCredentialRuntime} from "./credential_runtime.shared_leaf.js";
export type {RuntimeExecutable} from "./settings.contract.js";
const {runtimeExecutableRequirement, runtimeRequirement} = createCredentialRuntime({failure, makeError, normalizeError, success, isHHError});
export {runtimeExecutableRequirement, runtimeRequirement};
