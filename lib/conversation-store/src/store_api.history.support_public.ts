import { canonicalizeEvent } from "./message_body.js";
import type { CanonicalEvent } from "./canonical_event.contract.js";
import { historyFromNormalizedEvents } from "./message_body.js";
import { loadDatabaseProjection } from "./protocol_projection.js";
import { assertCompleteToolResults } from "./tool_history_validation.js";
import type { RuntimeEvent } from "./types.js";

/** Derive canonical context directly from the Host's immutable RAM event log.
 * Warm Sessions therefore do not depend on the previous SQLite commit.
 */
export function projectHistoryFromRuntimeEvents(events: readonly RuntimeEvent[], registryPath?: string) {
    const rules = loadDatabaseProjection(registryPath);
    const raw = [...events];
    const fragments = raw.map(event => canonicalizeEvent(event, rules));
    const history = historyFromNormalizedEvents(raw, fragments, rules);
    return { messages: assertCompleteToolResults(history.messages) };
}

/** Project one newly emitted Session event once, matching DB insertEvent. */
export function normalizeRuntimeEvent(event: RuntimeEvent, registryPath?: string): CanonicalEvent | null {
    return canonicalizeEvent(event, loadDatabaseProjection(registryPath));
}

/** Read only already-normalized fragments; raw events provide ordering and identity. */
export function projectHistoryFromCanonicalEvents(
    events: readonly RuntimeEvent[], fragments: readonly (CanonicalEvent | null)[],
    registryPath?: string,
) {
    const rules = loadDatabaseProjection(registryPath);
    const history = historyFromNormalizedEvents([...events], fragments, rules);
    return { messages: assertCompleteToolResults(history.messages) };
}
