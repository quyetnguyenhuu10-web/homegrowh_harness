import { hostError } from "../error.js"

export type ContextPromptBuildInput = {
  workspacePath: string
  workspaceActiveTemplate: string
  guideToolPrompt: string
}

/** Builds only the transient native SessionConfig prompt, never DB messages. */
export function buildContextPrompt(input: ContextPromptBuildInput): string {
  if (typeof input.workspacePath !== "string" || input.workspacePath.length === 0) {
    throw hostError("build_context_prompt", "validation_error", "context_prompt.workspacePath must be a non-empty path")
  }
  if (typeof input.workspaceActiveTemplate !== "string"
    || !input.workspaceActiveTemplate.includes("{{WORKSPACE_PATH}}")) {
    throw hostError("build_context_prompt", "validation_error", "context_prompt.workspaceActiveTemplate requires {{WORKSPACE_PATH}}")
  }
  if (typeof input.guideToolPrompt !== "string" || input.guideToolPrompt.trim().length === 0) {
    throw hostError("build_context_prompt", "validation_error", "context_prompt.guideToolPrompt must be non-empty")
  }
  const workspaceActive = input.workspaceActiveTemplate.replaceAll(
    "{{WORKSPACE_PATH}}", JSON.stringify(input.workspacePath),
  )
  return `${workspaceActive.trimEnd()}\n\n${input.guideToolPrompt.trim()}`
}
