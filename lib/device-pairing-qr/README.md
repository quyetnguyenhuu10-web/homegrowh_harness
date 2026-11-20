# `@hh/device-pairing-qr`

Independent TypeScript library for creating device pairing QR **bits**, without rendering a PNG, SVG, canvas, or HTML element.

## Public API

```ts
import { createDevicePairingQr } from "@hh/device-pairing-qr"

const { pairingCode, payload, size, bits } = createDevicePairingQr()

// bits[row * size + column] === 1: dark module
// bits[row * size + column] === 0: light module
```

The function takes **no arguments** and returns a new 256-bit random challenge encoded inside a scannable QR module matrix. `size` is the side length (in modules), and `bits` is a `Uint8Array` of **one 0/1 value per QR module**, row-major. It contains no image format data and **no 4-module quiet zone**; each UI must add the quiet zone itself when rendering.

`payload` uses `harness-pair:v1:<pairingCode>`. The consuming mobile/Web scanner must implement that scheme; without a Gateway address in the API, scanning this QR does **not automatically discover a Gateway**. Network discovery/connection information is a separate concern.

## Security boundary

This library **only generates** a challenge and QR bits; it does not create a device session, issue OAuth tokens, persist the challenge, or authenticate a device. The Gateway that calls it must:

1. Store a cryptographic hash of `pairingCode` with short TTL, single-use status and originating owner/device information.
2. Require approval from the already authenticated owner (or another comparably secure trust step) and verify the scanner's challenge before creating credentials.
3. Atomically consume the code; prevent replay, rate-limit attempts and never log the raw code or payload.

This token is a **pairing challenge**, not a Refresh Token or Access Token. Returning it to the displaying UI is necessary to show the QR; treat it as secret until consumed/expired. Caller determines expiry and pairing policy.

## Build and verification

```powershell
npm --prefix lib/device-pairing-qr ci
npm --prefix lib/device-pairing-qr run typecheck
npm --prefix lib/device-pairing-qr test
```

The test suite decodes the bit matrix using an independent QR decoder to verify the contents, without producing an image file.
