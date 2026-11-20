import {failure, makeError, normalizeError, success, isHHError} from "./error.shared_leaf.js";
import {createCredentialRuntime} from "./credential_runtime.shared_leaf.js";
export const runCredential = createCredentialRuntime({failure, makeError, normalizeError, success, isHHError}).runCredential;
