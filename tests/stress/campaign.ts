import { normalize_error } from "@hh/error-contract";
import type { HHError } from "@hh/error-contract";

export async function runSessionLanes<T>(
    items: readonly T[],
    run: (item: T) => Promise<void>,
    waitUntilLive: (item: T, lane: Promise<void>) => Promise<void>,
    releaseBarrier: () => void,
    stop: () => void,
): Promise<void> {
    const lanes: Promise<void>[] = [];
    let released = false;
    const release = (): void => {
        if (!released) { releaseBarrier(); released = true; }
    };
    try {
        for (const item of items) lanes.push(run(item));
        await Promise.all(items.map((item, index) => waitUntilLive(item, lanes[index]!)));
        release();
        await Promise.all(lanes);
    } catch (error) {
        const errors: HHError[] = [];
        const observed = new Set<unknown>();
        const remember = (value: unknown): void => {
            if (observed.has(value)) return;
            observed.add(value);
            const failure = normalize_error(value, { source: "stress_harness", operation: "run_session_lanes" });
            if (!errors.includes(failure)) errors.push(failure);
        };
        remember(error);
        for (const cleanup of [stop, release]) {
            try { cleanup(); }
            catch (failure) { remember(failure); }
        }
        for (const result of await Promise.allSettled(lanes)) {
            if (result.status === "rejected") remember(result.reason);
        }
        if (errors.length === 1) throw errors[0];
        throw {
            source: "stress_harness", operation: "run_session_lanes", type: "dependency_error",
            message: "Session lanes encountered independent failures", data: [], causes: errors,
        } satisfies HHError;
    }
}
