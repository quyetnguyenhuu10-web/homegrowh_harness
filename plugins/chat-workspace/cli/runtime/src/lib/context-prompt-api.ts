import { hostError } from "../error.shared_leaf.js"
import type { ContextPromptBuildInput } from "./context-prompt-api.contract.js";
import { normalizedGuideToolPrompt } from "./context-prompt.shared_leaf.js"


export type { ContextPromptBuildInput } from "./context-prompt-api.contract.js";

/** Stable, repository-independent Session instructions; never DB messages. */
export function buildContextPrompt(input: ContextPromptBuildInput): string {
  return normalizedGuideToolPrompt(input.guideToolPrompt, message => {
    throw hostError("build_context_prompt", "validation_error", message)
  })
}
