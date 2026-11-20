export interface ProcessBufferRequest {
  api: number;
  input?: Record<string, unknown>;
}

export interface ProcessBuffer {
  readonly pid: number | null;
  readonly closed: boolean;
  invoke(request: ProcessBufferRequest): Promise<unknown>;
  /** Rejects pending calls and resolves after the owned child exits. */
  close(): Promise<void>;
  shutdown(): Promise<void>;
}

export declare function createProcessBuffer(
  workerUrl: URL | string,
  options?: { args?: string[]; executable?: string; electron?: boolean },
): ProcessBuffer;

export declare function serveProcessBuffer(
  plugin: { invoke(request: ProcessBufferRequest): unknown | Promise<unknown> },
  options?: { serial?: boolean },
): void;
