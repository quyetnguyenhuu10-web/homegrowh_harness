/** Public local Node bridge. The caller supplies the native client/endpoint and
 * owns close(); native Hub owns addressed delivery and receipts. This entry adds
 * no connection, retry, process or payload policy and preserves the class identity. */
export { HubChannel } from "./hub-channel.js"
export type { HubMessage } from "./hub-channel.js"
