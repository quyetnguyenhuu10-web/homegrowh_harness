import type { HHError } from "./result.contract.js";

/** Declaration-only contract extracted from protocol.ts. Runtime APIs remain in their original owner. */

export type ServiceApiDescriptor = {
  id: number;
  name: string;
  input: boolean | Record<string, unknown>;
  output: boolean | Record<string, unknown>;
};

export type ServiceDescriptor = {
  capability: string;
  instance_id: string;
  generation: number;
  apis: ServiceApiDescriptor[];
};

export type ServiceRequestBase = {
  id: string;
  reply_address: string;
};

export type ServiceRequest = (ServiceRequestBase & {
  method: "resolve";
  capability: string;
  version?: string;
}) | (ServiceRequestBase & {
  method: "invoke";
  instance_id: string;
  generation: number;
  capability: string;
  name: string;
  input: Record<string, unknown>;
});

/** Result and errors retain the shared six-field error contract over node:v8. */
export type ServiceResult<T> =
    | { value: T; error: null }
    | { value: null; error: HHError };

export type ServiceResponse = {
    id: string;
    result: ServiceResult<unknown>;
};

export type ServiceReady =
    | { type: "ready"; ok: true }
    | { type: "ready"; ok: false; error: HHError };

