/** Data-only model capability declaration, independent from any Session runtime. */

import type { ModelModality } from "./model_multimodal.contract.js";
export type { ModelModality } from "./model_multimodal.contract.js";

export function modelMultimodal(model: Record<string, unknown>, field: string): ModelModality[] {
    if (model.multimodal === undefined) return [];
    if (!Array.isArray(model.multimodal)) throw new Error(field + " must be an array");
    const modalities: ModelModality[] = [];
    for (const [index, raw] of model.multimodal.entries()) {
        if (raw !== "image" && raw !== "video" && raw !== "audio") {
            throw new Error(field + "[" + index + "] must be image, video, or audio");
        }
        if (modalities.includes(raw)) throw new Error(field + " must not contain duplicates");
        modalities.push(raw);
    }
    return modalities;
}
