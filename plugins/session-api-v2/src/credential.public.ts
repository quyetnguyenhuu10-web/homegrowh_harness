import { failure, makeError, type Result } from "./error.shared_leaf.js";
import { runtimeExecutableRequirement } from "./settings.js";
import { runCredential } from "./run_credential.js";
export async function setCredential(
    settingsPath: string,
    credentialSignature: string,
    rawApiKey: string,
): Promise<Result<true>> {
    if (typeof credentialSignature !== "string" || credentialSignature.length === 0) {
        return failure(makeError(
            "set_credential",
            "validation_error",
            "credential_signature must be a non-empty string",
            [{ field: "credential_signature" }],
        ));
    }
    if (typeof rawApiKey !== "string" || rawApiKey.length === 0) {
        return failure(makeError(
            "set_credential",
            "validation_error",
            "raw_api_key must be a non-empty string",
            [{ field: "raw_api_key" }],
        ));
    }

    const executable = await runtimeExecutableRequirement(
        settingsPath,
        "credential_executable",
        "credential",
    );
    return executable.error === null
        ? runCredential(executable.value, credentialSignature, rawApiKey)
        : failure(executable.error);
}
