import { expect, test } from "bun:test"
import type { EmbeddedViewContext } from "../../../package/desktop_protocol/src/protocol.contract.js"
import type { OpenFileMountContext } from "../src/panel/embedded.contract.js"

/** The real Desktop Host mount contract must remain accepted by the plugin's
 * narrower data-only port. Tests may know the Host declaration; production
 * Open File boot must not import its runtime Public implementation. */
type Assignable<From, To> = [From] extends [To] ? true : false
const hostCanMountOpenFile: Assignable<EmbeddedViewContext, OpenFileMountContext> = true

test("Host embedded context satisfies the data-only Open File mount port", () => {
  const input: OpenFileMountContext = { runtimeId: "outlet-1", assetBase: "http://127.0.0.1/assets/" }
  expect(hostCanMountOpenFile).toBe(true)
  expect(Object.keys(input)).toEqual(["runtimeId", "assetBase"])
})
