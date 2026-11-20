import { expect, test } from "bun:test"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createMenuApi } from "../src/lib/menu-api.js"

test("menu config parser uses the owning CLI's canonical six-field error port", async () => {
  const api = createMenuApi(normalize_error)
  let reported: unknown
  api.setErrorHandler(error => { reported = error })
  try {
    const options = await api.listMenu()
    expect(options.length).toBeGreaterThan(0)
    expect(options.every(option => option.command.startsWith("/"))).toBe(true)
    expect(options.every(option => ["access", "model", "cancel"].includes(option.target))).toBe(true)
  } catch (cause) {
    // A missing config is an expected host configuration failure, not a
    // silently fabricated menu. Preserve the canonical causal envelope.
    expect(is_hh_error(cause)).toBe(true)
    expect(reported).toBe(cause)
    if (is_hh_error(cause)) {
      expect(cause.source).toBe("cli_menu")
      expect(cause.causes.every(is_hh_error)).toBe(true)
    }
  }
})
