/** Declaration-only contract extracted from canonical_event.ts. Runtime APIs remain in their original owner. */

import type { ProjectedEvent } from "./protocol_projection.contract.js";

export type CanonicalEvent = ProjectedEvent & {
  version: 1;
  message?: Record<string, unknown>;
  origin: "native" | "session";
};
