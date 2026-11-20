/** Declaration-only contract extracted from intervention_proof.ts. Runtime APIs remain in their original owner. */

export type NativeUserEvent = {
  kind: "event";
  sequence: bigint;
  timestamp_ms: bigint;
  source: "host_desktop";
  level: 2;
  type: "user_message";
  references: {
    type: string;
    value: string;
  }[];
  data: {
    content: string;
    input_id: string;
    model_id: string;
    provider: string;
    native_turn_id: string;
  };
};
