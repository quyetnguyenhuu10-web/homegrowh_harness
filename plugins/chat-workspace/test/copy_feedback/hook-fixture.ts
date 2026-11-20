// Isolated hook lifecycle harness: the parent test launches this in its own Bun
// process so the React mock cannot affect any renderer tests in the main suite.
import { mock } from "bun:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
const sdkRequire = createRequire(new URL("../../../../package/chat-ui-react/package.json", import.meta.url))

type Owner = { state: boolean; effect?: () => (() => void); cleanup?: () => void }
let owner: Owner = { state: false }
mock.module(sdkRequire.resolve("react"), () => ({
  useState(initial: boolean) {
    const current = owner
    return [initial, (value: boolean) => { current.state = value }]
  },
  useRef<T>(initial: T) { return { current: initial } },
  useCallback<T>(callback: T) { return callback },
  useEffect(effect: () => (() => void)) { owner.effect = effect },
}))

const { useCopyFeedback } = await import("../../../../package/chat-ui-react/src/presentation/copy_feedback.js")
let now = 0, nextId = 0
const timers = new Map<number, { at: number; callback: () => void }>()
const nativeSetTimeout = globalThis.setTimeout, nativeClearTimeout = globalThis.clearTimeout
globalThis.setTimeout = ((callback: () => void, delay: number) => {
  const id = ++nextId
  timers.set(id, { at: now + delay, callback })
  return id
}) as typeof setTimeout
globalThis.clearTimeout = ((id: number) => { timers.delete(id) }) as typeof clearTimeout
const advance = (ms: number) => {
  now += ms
  for (const [id, timer] of [...timers]) {
    if (timer.at > now) continue
    timers.delete(id)
    timer.callback()
  }
}
const mount = () => {
  const current: Owner = { state: false }
  owner = current
  const [initial, update] = useCopyFeedback()
  assert.equal(initial, false)
  current.cleanup = current.effect!()
  return { current, update }
}
try {
  const first = mount(), second = mount()
  first.update(true)
  assert.equal(first.current.state, true)
  assert.equal(second.current.state, false)
  advance(1499)
  assert.equal(first.current.state, true)
  advance(1)
  assert.equal(first.current.state, false)
  assert.equal(timers.size, 0)

  first.update(true)
  advance(1000)
  first.update(true)
  assert.equal(timers.size, 1, "repeated success must replace, not stack, timers")
  advance(500)
  assert.equal(first.current.state, true, "old deadline cleared the new feedback")
  second.update(true)
  advance(1000)
  assert.equal(first.current.state, false)
  assert.equal(second.current.state, true)
  second.update(false)
  assert.equal(second.current.state, false)
  assert.equal(timers.size, 0, "failure must clear success feedback")

  first.update(true)
  first.current.cleanup!()
  assert.equal(timers.size, 0, "unmount leaked its timer")
  first.update(true)
  assert.equal(timers.size, 0, "late clipboard completion scheduled a timer after unmount")

  // React StrictMode replays setup/cleanup before interaction.
  first.current.cleanup = first.current.effect!()
  first.update(true)
  assert.equal(timers.size, 1)
  advance(1500)
  assert.equal(first.current.state, false)
  first.current.cleanup()
  second.current.cleanup!()
  console.log("PASS copy feedback expiry, repeated success, independent buttons, failure, late completion and StrictMode cleanup")
} finally {
  globalThis.setTimeout = nativeSetTimeout
  globalThis.clearTimeout = nativeClearTimeout
}
