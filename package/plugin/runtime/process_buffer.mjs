/** Deployed compatibility entry for older managed workers and process clients.
 * Both this path and the published package subpath execute the same compiled
 * Public transport. No second process buffer implementation is retained. */
export { createProcessBuffer, serveProcessBuffer } from "../dist/process_buffer.public.js";
