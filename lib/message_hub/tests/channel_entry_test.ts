import assert from "node:assert/strict"
import { test } from "bun:test"
import { HubChannel as Public } from "../ts/channel.public.js"
import { HubChannel as Implementation } from "../ts/hub-channel.js"

test("channel public entry preserves the existing class without constructing a bridge", () => {
  assert.equal(Public, Implementation)
  assert.equal(Public.prototype, Implementation.prototype)
})
