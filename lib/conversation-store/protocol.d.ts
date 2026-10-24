export type UInt64 = number | bigint;

export type EventReference = {
    type: string;
    value: string;
};

export type RuntimeEvent = {
    row_position?: UInt64;
    kind: string;
    sequence: UInt64;
    timestamp_ms: UInt64;
    source: string;
    level: number;
    type: string;
    references: EventReference[];
    data: unknown;
    error?: unknown;
    command_id?: UInt64;
    state?: string;
    result?: unknown;
    protocol_version?: number;
    exit_code?: number;
};

export type DatabaseLocation = {
    directory: string;
    file: string;
};
export type ProtocolSelection = { protocol_registry_path?: string };

export type AppendInput = DatabaseLocation & ProtocolSelection & {
    event: RuntimeEvent;
};

export type AppendBatchInput = DatabaseLocation & ProtocolSelection & {
    events: RuntimeEvent[];
};

export type DeleteInput = DatabaseLocation & {
    row_position: UInt64;
};

export type InsertAfterInput = DatabaseLocation & ProtocolSelection & {
    row_position: UInt64;
    event: RuntimeEvent;
};

export type ReadAllInput = DatabaseLocation;
export type ReadMessageBodyInput = DatabaseLocation & ProtocolSelection;
export type MaterializeNormalizedInput = DatabaseLocation & ProtocolSelection;
export type ReadNormalizedInput = DatabaseLocation & ProtocolSelection;
export type ReadProtocolHistoryInput = DatabaseLocation & ProtocolSelection & {
    endpoint_url: string;
    include_thinking_in_history?: boolean;
};
export type GetSessionCurrentInput = DatabaseLocation & ProtocolSelection;
export type ReadDisplayCacheDeltaInput = DatabaseLocation & {
    limit: number;
    payload_types?: string[];
};

export type ReadEventPageInput = DatabaseLocation & {
    before_row_position?: UInt64;
    after_row_position?: UInt64;
    limit: number;
};
