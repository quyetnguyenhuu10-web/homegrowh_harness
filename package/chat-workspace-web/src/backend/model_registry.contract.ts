/** The Send lifecycle only reads model ownership; namespace grants and
 * registration belong to the Host Models owner. No runtime registry dependency. */
export type OwnedModelLookup<Model> = {
  owns(modelId: string): boolean
  get(modelId: string): Model | undefined
}

/** A model definition stored by the registry; runtime validation remains
 * owned by the registry, while the wire protocol keeps its own declaration. */
export type OwnedModelDefinition = {
  model_id: string
  name: string
  active_endpoint: string
  credential_id: string
  provider_id: string
  protocol_id: string
  transport_id: "http_sse"
  context_limit: number
  compact_threshold: number
  include_thinking_in_history: boolean
  reasoning_efforts: string[]
  transcript?: boolean
  reasoning_effort?: string
  multimodal?: string[]
}
