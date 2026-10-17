import type { HHError } from "@hh/error-contract";

/** Result and errors retain the shared six-field error contract over node:v8. */
export type ServiceResult<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };

export type ServiceApiDescriptor = {
    id: number;
    name: string;
    input: boolean | Record<string, unknown>;
    output: boolean | Record<string, unknown>;
};

/** The Host receives only callable APIs and an opaque versioned instance handle. */
export type ServiceDescriptor = {
    capability: string;
    instance_id: string;
    generation: number;
    apis: ServiceApiDescriptor[];
};

type ServiceRequestBase = {
    id: string;
    reply_address: string;
};

export type ServiceRequest =
    | (ServiceRequestBase & {
        method: "resolve";
        capability: string;
        version?: string;
    })
    | (ServiceRequestBase & {
        method: "invoke";
        instance_id: string;
        generation: number;
        capability: string;
        name: string;
        input: Record<string, unknown>;
    });

export type ServiceResponse = {
    id: string;
    result: ServiceResult<unknown>;
};

export type ServiceReady =
    | { type: "ready"; ok: true }
    | { type: "ready"; ok: false; error: HHError };

export const SERVICE_REQUEST_ADDRESS = "plugin.service.requests";
export const SERVICE_READY_ADDRESS = "host.plugin.ready";
/** RPC wire revision; separate from capability semantic versions. */
export const SERVICE_PROTOCOL_VERSION = 2;
