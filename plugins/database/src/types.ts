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

export type AppendInput = DatabaseLocation & {
    event: RuntimeEvent;
};

export type AppendBatchInput = DatabaseLocation & {
    events: RuntimeEvent[];
};

export type DeleteInput = DatabaseLocation & {
    row_position: UInt64;
};

export type InsertAfterInput = DatabaseLocation & {
    row_position: UInt64;
    event: RuntimeEvent;
};

export type ReadAllInput = DatabaseLocation;
export type ReadMessageBodyInput = DatabaseLocation;
export type GetSessionCurrentInput = DatabaseLocation;
export type ReadEventPageInput = DatabaseLocation & {
    before_row_position?: UInt64;
    after_row_position?: UInt64;
    limit: number;
};
