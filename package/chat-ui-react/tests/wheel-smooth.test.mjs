import assert from "node:assert/strict"
import { test } from "node:test"
import { attachInstantWheelScroll } from "../dist/presentation/chat_container/wheel_scroll.js"

function harness(initial = 200, maximum = 900) {
  const originalFrame = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  const originalMotion = globalThis.matchMedia
  const scheduled = new Map()
  let nextFrame = 0
  let lastTime = 0
  let scrollTop = initial
  let listener
  let removed = false
  globalThis.requestAnimationFrame = callback => {
    const id = ++nextFrame
    scheduled.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = id => scheduled.delete(id)
  globalThis.matchMedia = () => ({ matches: false })
  const node = {
    get scrollTop() { return scrollTop },
    set scrollTop(value) { scrollTop = Math.min(maximum, Math.max(0, value)) },
    scrollHeight: maximum + 500,
    clientHeight: 500,
    addEventListener(type, callback, options) {
      assert.equal(type, "wheel")
      assert.equal(options.passive, false)
      listener = callback
    },
    removeEventListener(type, callback) {
      assert.equal(type, "wheel")
      assert.strictEqual(callback, listener)
      removed = true
    },
  }
  let released = false
  const positions = []
  const detach = attachInstantWheelScroll(node, () => ({
    clientHeight: node.clientHeight, maximum,
  }), () => positions.push(node.scrollTop))
  return {
    node, positions, scheduled,
    setReducedMotion(matches) { globalThis.matchMedia = () => ({ matches }) },
    wheel(deltaY, { mode = 0, cancelable = true, ctrlKey = false } = {}) {
      let prevented = false
      listener({
        deltaX: 0, deltaY, deltaMode: mode, ctrlKey, metaKey: false,
        cancelable, defaultPrevented: false, target: null,
        timeStamp: lastTime,
        preventDefault() { prevented = true },
      })
      return prevented
    },
    frame(ms = 16) {
      lastTime += ms
      const pending = [...scheduled.entries()]
      scheduled.clear()
      for (const [, callback] of pending) callback(lastTime)
    },
    finish() {
      for (let i = 0; i < 80 && scheduled.size; i++) this.frame()
      assert.equal(scheduled.size, 0, "Wheel animation should settle")
    },
    dispose() {
      if (!released) { detach(); released = true }
      globalThis.requestAnimationFrame = originalFrame
      globalThis.cancelAnimationFrame = originalCancel
      globalThis.matchMedia = originalMotion
      return removed
    },
  }
}

test("detented wheel progresses through intermediate pixels and accumulates consecutive notches", () => {
  const wheel = harness()
  try {
    assert.equal(wheel.wheel(120), true)
    assert.equal(wheel.node.scrollTop, 200)
    assert.deepEqual(wheel.positions, [200], "Up/down intent is notified before easing")
    wheel.frame()
    assert.ok(wheel.node.scrollTop > 200 && wheel.node.scrollTop < 320)
    const first = wheel.node.scrollTop
    assert.equal(wheel.wheel(120), true)
    wheel.frame()
    assert.ok(wheel.node.scrollTop > first && wheel.node.scrollTop < 440)
    wheel.finish()
    assert.ok(Math.abs(wheel.node.scrollTop - 440) < 1)
  } finally {
    assert.equal(wheel.dispose(), true)
  }
})

test("reversed wheel direction changes motion immediately and external scrolling cancels the tween", () => {
  const wheel = harness()
  try {
    wheel.wheel(360)
    wheel.frame()
    const movingDown = wheel.node.scrollTop
    wheel.wheel(-120)
    wheel.frame()
    assert.ok(wheel.node.scrollTop < movingDown, "Reverse wheel must not keep drifting down")
    wheel.node.scrollTop = 700 // scrollbar, keyboard or anchor restoration
    wheel.frame()
    assert.equal(wheel.node.scrollTop, 700)
    assert.equal(wheel.scheduled.size, 0)
  } finally {
    wheel.dispose()
  }
})

test("precise trackpad pixels stay synchronous, reduced motion and native scroll do not double-animate", () => {
  const wheel = harness()
  try {
    assert.equal(wheel.wheel(2.5), true)
    assert.equal(wheel.node.scrollTop, 202.5)
    assert.equal(wheel.scheduled.size, 0)
    wheel.setReducedMotion(true)
    wheel.wheel(120)
    assert.equal(wheel.node.scrollTop, 322.5)
    assert.equal(wheel.scheduled.size, 0)
    wheel.setReducedMotion(false)
    wheel.wheel(120)
    assert.equal(wheel.scheduled.size, 1)
    assert.equal(wheel.wheel(12, { cancelable: false }), false)
    assert.equal(wheel.scheduled.size, 0)
    assert.equal(wheel.wheel(12, { ctrlKey: true }), false)
    assert.equal(wheel.scheduled.size, 0)
  } finally {
    wheel.dispose()
  }
})

test("physical edge clamps the next frame; unmount cancels pending wheel motion", () => {
  const wheel = harness(900, 900)
  try {
    assert.equal(wheel.wheel(120), true)
    assert.equal(wheel.node.scrollTop, 900)
    assert.equal(wheel.scheduled.size, 1)
    wheel.frame()
    assert.equal(wheel.scheduled.size, 0)
    wheel.wheel(-120)
    assert.equal(wheel.scheduled.size, 1)
  } finally {
    assert.equal(wheel.dispose(), true)
    assert.equal(wheel.scheduled.size, 0)
  }
})
