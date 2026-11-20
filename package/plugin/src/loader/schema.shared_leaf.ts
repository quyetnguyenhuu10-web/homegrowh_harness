// @shared-leaf-reason: Manifest validation and API schema compilation must construct the same AJV instance with identical HH uint64 custom keyword semantics, strict mode and error aggregation.
// @shared-leaf-alternatives: Two independent validators would duplicate plugin protocol parsing rules and could accept different manifests and invocation schemas; composing one instance at registry level would change validator initialization and error locality.
import { Ajv2020 } from "ajv/dist/2020.js";

const uint64Max = (1n << 64n) - 1n;

function validHhInteger(type: string, value: unknown): boolean {
    const integer = typeof value === "bigint"
        ? value
        : typeof value === "number" && Number.isSafeInteger(value)
            ? BigInt(value)
            : null;
    if (integer === null || integer < 0n || integer > uint64Max) {
        return false;
    }
    return type === "uint64" || (type === "uint64-positive" && integer > 0n);
}

export function createValidator(): Ajv2020 {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    ajv.addKeyword({
        keyword: "x-hh-type",
        schemaType: "string",
        metaSchema: { enum: ["uint64", "uint64-positive"] },
        errors: false,
        validate: validHhInteger,
    });
    return ajv;
}
