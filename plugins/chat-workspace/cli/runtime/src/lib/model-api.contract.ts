/** Declaration-only contract extracted from model-api.ts. Runtime APIs remain in their original owner. */

export type ModelOption = {
  provider: string;
  model_id: string;
  name: string;
  credential_signature: string;
  context_limit: number;
  reasoning_efforts?: string[];
  reasoning_effort?: string;
};

export type ModelApi = {
  listModels(): Promise<ModelOption[]>;
  activeModel(): Promise<ModelOption>;
  setActiveModel(modelId: string, reasoningEffort: string | null): Promise<void>;
  setErrorHandler(handler: (error: unknown) => void): void;
};
