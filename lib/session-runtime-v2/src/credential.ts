import {failure, makeError, normalizeError, success, isHHError} from "./error.shared_leaf.js";
import {createCredentialRuntime} from "./credential_runtime.shared_leaf.js";
export const setCredential = createCredentialRuntime({failure, makeError, normalizeError, success, isHHError}).setCredential;
