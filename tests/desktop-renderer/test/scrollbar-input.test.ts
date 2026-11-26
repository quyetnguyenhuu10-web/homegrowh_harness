import { expect, test } from 'bun:test'
import { attachScrollbarInput } from '../../../package/chat-ui-react/src/presentation/chat_container/scrollbar_input.js'
import type { ScrollbarReaderInput } from '../../../package/chat-ui-react/src/presentation/chat_container/scrollbar_input.contract.js'

function fixture() {
  const listeners = new Map<string, (event: PointerEvent) => void>()
  const captured = new Set<number>()
  const events: ScrollbarReaderInput[] = []
  const viewport = { scrollTop: 1000, dataset: {} as Record<string, string>, focus() {},
    addEventListener() {}, removeEventListener() {} }
  const bounds = { clientHeight: 200, scrollHeight: 2200, maximum: 2000 }
  const surface = {
    dataset: {} as Record<string, string>,
    addEventListener(type: string, listener: (event: PointerEvent) => void) { listeners.set(type, listener) },
    removeEventListener(type: string) { listeners.delete(type) },
    setPointerCapture(id: number) { captured.add(id) },
    hasPointerCapture(id: number) { return captured.has(id) },
    releasePointerCapture(id: number) { captured.delete(id) },
    getBoundingClientRect() { return { top: 0 } },
  }
  const release = attachScrollbarInput(viewport as unknown as HTMLDivElement, surface as unknown as HTMLElement,
    () => bounds, event => events.push(event))
  const send = (type: string, y: number, id = 1) => {
    let prevented = false
    listeners.get(type)?.({ button: 0, pointerType: 'mouse', pointerId: id, clientY: y,
      preventDefault() { prevented = true } } as PointerEvent)
    return prevented
  }
  return { viewport, bounds, events, send, captured, release, listeners, surface }
}

test('thumb movement stays relative after a history window changes scrollTop and range', () => {
  const f = fixture()
  expect(f.send('pointerdown', 100)).toBe(true)
  expect(f.surface.dataset.dragging).toBe('true')
  f.send('pointermove', 90)
  expect(f.viewport.scrollTop).toBeCloseTo(890)
  // Anchor correction while the same pointer remains held, with no wheel.
  f.viewport.scrollTop = 2800
  f.bounds.scrollHeight = 4200; f.bounds.maximum = 4000
  f.send('pointermove', 89)
  expect(f.viewport.scrollTop).toBeLessThan(2800)
  expect(f.viewport.scrollTop).toBeGreaterThan(2700)
  expect(f.events.map(event => event.phase)).toEqual(['begin', 'move', 'move'])
  expect(f.events.at(-1)?.direction).toBe('older')
  f.send('pointerup', 89)
  expect(f.captured.size).toBe(0)
  expect(f.surface.dataset.dragging).toBeUndefined()
  expect(f.events.at(-1)?.phase).toBe('end')
  f.release()
})

test('a new drag needs no wheel to establish its own reading intent', () => {
  const f = fixture()
  f.send('pointerdown', 100); f.send('pointermove', 95); f.send('pointerup', 95)
  f.viewport.scrollTop = 1000
  f.send('pointerdown', 100); f.send('pointermove', 105)
  expect(f.viewport.scrollTop).toBeGreaterThan(1000)
  expect(f.events.at(-1)?.direction).toBe('newer')
  f.release()
  expect(f.captured.size).toBe(0)
  expect(f.surface.dataset.dragging).toBeUndefined()
  expect(f.listeners.size).toBe(0)
})

test('cancel/lost capture ends one gesture and another pointer cannot move it', () => {
  const f = fixture()
  f.send('pointerdown', 100)
  f.send('pointermove', 10, 2)
  expect(f.viewport.scrollTop).toBe(1000)
  f.send('pointercancel', 100)
  expect(f.surface.dataset.dragging).toBeUndefined()
  f.send('lostpointercapture', 100)
  expect(f.events.filter(event => event.phase === 'end')).toHaveLength(1)
  f.send('pointermove', 90)
  expect(f.viewport.scrollTop).toBe(1000)
  f.release()
})

test('track clicks retain page-up/page-down navigation', () => {
  const f = fixture()
  f.send('pointerdown', 5)
  expect(f.viewport.scrollTop).toBe(800)
  expect(f.events.at(-1)?.direction).toBe('older')
  f.send('pointerup', 5)
  f.send('pointerdown', 195)
  expect(f.viewport.scrollTop).toBe(1000)
  expect(f.events.at(-1)?.direction).toBe('newer')
  f.release()
})
