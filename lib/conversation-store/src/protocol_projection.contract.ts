/** Declaration-only contract extracted from protocol_projection.ts. Runtime APIs remain in their original owner. */

export type Path = readonly (string | number)[];

export type LogicalEvent = "user" | "request_start" | "declare_request" | "complete_request" | "content" | "reasoning" | "tool_call" | "tool_result" | "generated_image" | "summary" | "summary_finished" | "compaction_session_current";

export type SelectorRule = {
  match: readonly {
    path: Path;
    equals?: unknown;
    nonempty_array?: true;
  }[];
  content?: readonly Path[];
  provider?: readonly Path[];
  model_id?: readonly Path[];
  value?: readonly Path[];
  index?: readonly Path[];
  turn_id?: readonly Path[];
  outputs?: readonly string[];
};

export type DatabaseProjection = Readonly<Record<LogicalEvent, SelectorRule>>;

export type StreamRule = {
  items: Path;
  delta: Path;
  fields: readonly string[];
} | {
  event_type: Path;
  values: readonly string[];
};

export type ProtocolRules = {
  events: DatabaseProjection;
  streamDeltas: readonly StreamRule[];
  nativeSnapshots: readonly NativeSnapshotRule[];
  nativeResponse: NativeResponseRule | null;
};

export type NativeResponseRule = {
  match: readonly {
    path: Path;
    equals: unknown;
  }[];
  json: Path;
  authoritativeOutput: Path;
  cases: readonly {
    action: "response_output";
    match: readonly {
      path: Path;
      equals: unknown;
    }[];
    value: Path;
  }[];
};

export type NativeSnapshotRule = {
  action: "content" | "reasoning" | "tool_call";
  match: readonly {
    path: Path;
    equals: unknown;
  }[];
  parts?: Path;
  part_type?: string;
  part_text?: Path;
  id?: Path;
  name?: Path;
  arguments?: Path;
  index?: Path;
};

export type ProjectedEvent = {
  action: LogicalEvent | "response_output";
  value?: unknown;
  index?: unknown;
  turnId?: unknown;
  content?: unknown;
  provider?: unknown;
  modelId?: unknown;
  outputs?: readonly string[];
};
