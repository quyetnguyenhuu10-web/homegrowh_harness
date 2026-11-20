/** QR matrix in row-major order: bits[row * size + column] is 1 for dark, 0 for light. */
export type DevicePairingQr = {
  /** Cryptographically random challenge to hash/store in the Gateway pairing registry. */
  pairingCode: string
  /** QR content. Receiving apps parse this scheme and send the code to the Gateway. */
  payload: string
  /** Width and height (same) of the QR module matrix, without the quiet zone. */
  size: number
  /** Raw QR modules, *not* PNG/SVG/image bytes. A renderer chooses appearance. */
  bits: Uint8Array
}
