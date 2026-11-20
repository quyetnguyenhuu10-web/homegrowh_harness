export type FileLockError = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: FileLockError[]
}
export type LockedFile = {
  read(): Promise<string>
  write(text: string): Promise<void>
  restore(): Promise<void>
  commit(): Promise<void>
  /** Idempotent; resolves only after the owned process has closed. */
  close(): Promise<void>
}
export type NativeFileLockOptions = {
  /** Caller-owned executable selection. Never discovered or installed by this SDK. */
  executable: string
  /** Arguments selecting the native line-delimited file-lock protocol. */
  args?: readonly string[]
  /** Diagnostic layer name; native structured errors are always forwarded unchanged. */
  source?: string
}
