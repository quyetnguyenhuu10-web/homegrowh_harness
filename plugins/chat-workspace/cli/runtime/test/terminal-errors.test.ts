import { expect, test } from "bun:test"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/error-contract"
import {
  isMissingTerminalRuntime, normalizeTerminalError, terminalBridgeError,
} from "../src/package/terminal-bridge.js"

test("terminal transport error is normalized to HHError without losing OS details", () => {
  const native = Object.assign(
    new Error("connect ENOENT \\\\.\\pipe\\hh-terminal-v2-fixture"),
    {
      code: "ENOENT",
      errno: -4058,
      syscall: "connect",
      address: "\\\\.\\pipe\\hh-terminal-v2-fixture",
    },
  )
  const error = normalizeTerminalError(native, "terminal_list", "hh-terminal-v2-fixture", normalize_error)
  expect(is_hh_error(error)).toBe(true)
  expect(error).toMatchObject({
    source: "terminal_bridge", operation: "terminal_list", type: "system_error",
  })
  expect(error.data).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "ENOENT", errno: -4058, syscall: "connect" }),
  ]))
  expect(isMissingTerminalRuntime(error)).toBe(true)
})

test("terminal runtime HHError and nested causes are forwarded verbatim", () => {
  const nested: HHError = {
    source: "account_sandbox", operation: "CreateProcessW", type: "system_error",
    message: "Access denied", data: [{ code: 5 }], causes: [],
  }
  const native: HHError = {
    source: "terminal_runtime", operation: "terminal_run", type: "dependency_error",
    message: "Cannot launch terminal", data: [], causes: [nested],
  }
  expect(normalizeTerminalError(native, "terminal_command", "some-pipe", normalize_error)).toBe(native)
  expect(isMissingTerminalRuntime(native)).toBe(false)
})

test("invalid terminal frames use HHError, not native Error", () => {
  const error = terminalBridgeError("terminal_stream", "protocol_error",
    "Invalid terminal stream frame", [{ endpoint: "hh-terminal-v2-fixture-events" }])
  expect(is_hh_error(error)).toBe(true)
  expect(error.causes).toEqual([])
  expect(isMissingTerminalRuntime(error)).toBe(false)
})
