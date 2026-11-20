import type { UInt64 } from "../uint64.contract.js";

/** Native runtime command receipt shape, independent of the Host's reader
 * implementation and safe for both direct runtime and session API callers. */
export type CommandResult = {
    command_id: UInt64;
    state: string;
    result: unknown;
};
