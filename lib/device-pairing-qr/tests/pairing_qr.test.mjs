import assert from "node:assert/strict"
import { test } from "node:test"
import jsQR from "jsqr"
import { createDevicePairingQr } from "../dist/pairing_qr.public.js"

test("parameterless public API returns QR bits and a secure pairing challenge", () => {
  assert.equal(createDevicePairingQr.length, 0)
  const first = createDevicePairingQr()
  const second = createDevicePairingQr()
  for (const item of [first, second]) {
    assert.match(item.pairingCode, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(Buffer.from(item.pairingCode, "base64url").length, 32)
    assert.equal(item.payload, `harness-pair:v1:${item.pairingCode}`)
    assert.ok(Number.isInteger(item.size) && item.size >= 21)
    assert.equal(item.size % 4, 1)
    assert.ok(item.bits instanceof Uint8Array)
    assert.equal(item.bits.length, item.size * item.size)
    assert.ok(item.bits.every(bit => bit === 0 || bit === 1))
    assert.ok(item.bits.some(bit => bit === 1))
    assert.ok(item.bits.some(bit => bit === 0))
  }
  assert.notEqual(first.pairingCode, second.pairingCode)
  assert.notDeepEqual(first.bits, second.bits)
})

test("QR matrix is machine-decodable after a caller renders the modules", () => {
  const { payload, size, bits } = createDevicePairingQr()
  const quietZone = 4
  const scale = 8
  const width = (size + quietZone * 2) * scale
  const rgba = new Uint8ClampedArray(width * width * 4)
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const row = Math.floor(y / scale) - quietZone
      const col = Math.floor(x / scale) - quietZone
      const dark = row >= 0 && row < size && col >= 0 && col < size && bits[row * size + col] === 1
      const offset = (y * width + x) * 4
      const color = dark ? 0 : 255
      rgba[offset] = color
      rgba[offset + 1] = color
      rgba[offset + 2] = color
      rgba[offset + 3] = 255
    }
  }
  const decoded = jsQR(rgba, width, width)
  assert.equal(decoded?.data, payload)
})
