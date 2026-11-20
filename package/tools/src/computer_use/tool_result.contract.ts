/** Declaration-only contract extracted from tool_result.ts. Runtime APIs remain in their original owner. */

import type { HHError } from "../_shared/tool_error.contract.js";

export type ComputerUseOutcome = {
  value: unknown;
  error: null;
} | {
  value: null;
  error: HHError;
};
