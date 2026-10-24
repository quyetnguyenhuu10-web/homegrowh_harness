import { serveProcessBuffer } from "../runtime/process_buffer.mjs";
import { writeFileSync } from "node:fs";

const received = [];
serveProcessBuffer({
  async invoke({ api, input }) {
    if (api === 1) return { pid: process.pid, input };
    if (api === 2) {
      await new Promise(resolve => setTimeout(resolve, input.delay ?? 0));
      return { id: input.id };
    }
    if (api === 3) throw new Error("Worker-side failure");
    if (api === 4) process.exit(7);
    if (api === 5) { received.push(input.value); return [...received]; }
    if (api === 6) {
      writeFileSync(input.startedFile, String(process.pid));
      return new Promise(() => {}); // A live operation that cannot finish.
    }
    if (api === 7) return { args: process.argv.slice(2), pid: process.pid };
    throw new Error("Unknown fixture method");
  },
}, { serial: true });
