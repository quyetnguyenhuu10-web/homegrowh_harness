import { randomBytes } from "node:crypto"
import qrcode from "qrcode-generator"
import type { DevicePairingQr } from "./pairing_qr.contract.js"

export type { DevicePairingQr } from "./pairing_qr.contract.js"

/**
 * Generate a brand-new QR device-pairing challenge and return raw QR modules.
 * No arguments, storage, networking, rendering or pairing authorization.
 *
 * The Gateway must register a hash of pairingCode with a short expiration,
 * approve and consume the challenge exactly once before issuing device tokens.
 */
export function createDevicePairingQr(): DevicePairingQr {
  const pairingCode = randomBytes(32).toString("base64url")
  const payload = `harness-pair:v1:${pairingCode}`

  const qr = qrcode(0, "Q")
  qr.addData(payload, "Byte")
  qr.make()

  const size = qr.getModuleCount()
  const bits = new Uint8Array(size * size)
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      bits[row * size + column] = qr.isDark(row, column) ? 1 : 0
    }
  }

  return { pairingCode, payload, size, bits }
}
