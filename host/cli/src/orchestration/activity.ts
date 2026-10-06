import type { RuntimeEvent } from "../runtime.js";
import { hostError } from "../support.js";
export class RuntimeActivity {
  version = 0;
  private ended = false;
  private failure: unknown;
  private waiters = new Set<() => void>();
  event(event: RuntimeEvent) {
    const data = event.data as { error?: unknown } | null;
    if (event.type === "request_failed" || event.kind === "runtime_failed") this.failure = data?.error;
    if (["tool_ready", "request_finished", "request_failed"].includes(event.type) || this.failure) this.wake();
  }
  end() { this.ended = true; this.wake(); }
  fail(error: unknown) { this.failure = error; this.wake(); }
  private wake() { ++this.version; for (const done of this.waiters) done(); this.waiters.clear(); }
  check() {
    if (this.failure) throw this.failure;
    if (this.ended) throw hostError("host_cli", "wait_request", "protocol_error", "Runtime event stream reached EOF");
  }
  async wait(version: number, signal?: AbortSignal) {
    this.check();
    if (signal?.aborted || version !== this.version) return;
    await new Promise<void>(resolve => {
      const done = () => { this.waiters.delete(done); signal?.removeEventListener("abort", done); resolve(); };
      this.waiters.add(done); signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted || version !== this.version) done();
    });
    if (!signal?.aborted) this.check();
  }
}
