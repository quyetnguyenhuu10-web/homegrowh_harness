/** Public Plugin Service wire protocol: data contracts and immutable addresses.
 * The implementation contains no transport state; constants retain one owner.
 */
export type {
  ServiceResult, ServiceApiDescriptor, ServiceDescriptor,
  ServiceRequest, ServiceResponse, ServiceReady,
} from "./protocol.contract.js";
export {
  SERVICE_REQUEST_ADDRESS, SERVICE_READY_ADDRESS, SERVICE_PROTOCOL_VERSION,
} from "./protocol.constants.shared_leaf.js";
