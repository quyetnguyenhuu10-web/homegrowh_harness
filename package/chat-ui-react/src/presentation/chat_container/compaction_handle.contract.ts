/** Declaration-only contract extracted from compaction_handle.ts. Runtime APIs remain in their original owner. */

export type CompactionHandle = {
  readonly id: string;
  update(value: {
    seconds: number;
  }): boolean;
  finish(value?: {
    seconds?: number;
  }): boolean;
};
