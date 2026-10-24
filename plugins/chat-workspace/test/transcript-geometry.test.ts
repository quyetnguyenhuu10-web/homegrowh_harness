import { expect, test } from "bun:test"
import { createTranscriptGeometry, type GeometryRow } from "../../../package/chat-workspace/src/presentation/chat_container/transcript_geometry.js"

test("cached anchors use every natural row box, including user messages", () => {
  const geometry = createTranscriptGeometry()
  geometry.replace([
    { id: "user", height: 48.5 },
    { id: "thinking", height: 80.25 },
    { id: "reply", height: 140.75 },
  ])
  geometry.spacing(18.25, 2.5)
  expect(geometry.top("user")).toBe(18.25)
  expect(geometry.top("thinking")).toBe(69.25)
  expect(geometry.anchor(0)).toEqual({ id: "user", offset: 18.25 })
  expect(geometry.anchor(149.5)).toEqual({ id: "reply", offset: 2.5 })
  expect(geometry.anchor(400)).toBeNull()
  expect(geometry.trimmed(1)).toBe(51)
  geometry.resize("thinking", 100.25)
  expect(geometry.top("reply")).toBe(172)
  expect(geometry.anchor(180)).toEqual({ id: "reply", offset: -8 })
  geometry.replace([{ id: "only-user", height: 70 }])
  expect(geometry.anchor(30)).toEqual({ id: "only-user", offset: -11.75 })
  expect(geometry.top("removed")).toBeUndefined()
  geometry.replace([])
  expect(geometry.anchor(0)).toBeNull()
})

test("resizing any preceding row updates normal-flow anchor positions", () => {
  const geometry = createTranscriptGeometry()
  geometry.replace([{ id: "user", height: 48 },
    { id: "reply", height: 100 }])
  expect(geometry.anchor(0)).toEqual({ id: "user", offset: 0 })
  for (let i = 0; i < 500; i++) {
    geometry.resize("reply", 100 + i)
    expect(geometry.top("user")).toBe(0)
    expect(geometry.top("reply")).toBe(48)
  }
  geometry.resize("user", 64)
  expect(geometry.top("reply")).toBe(64)
  geometry.spacing(20, 8)
  expect(geometry.top("user")).toBe(20)
  expect(geometry.top("reply")).toBe(92)
  expect(geometry.anchor(20)).toEqual({ id: "user", offset: 0 })
  expect(geometry.anchor(92)).toEqual({ id: "reply", offset: 0 })
})

test("indexed lookups agree with a linear reference across resize, reorder, trim, prepend and empty pages", () => {
  const geometry = createTranscriptGeometry()
  let seed = 49817
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 }
  let rows: GeometryRow[] = Array.from({ length: 240 }, (_, i) => ({ id: `row-${i}`,
    height: Math.floor(random() * 1000) / 8 }))
  let origin = 18, gap = 0
  geometry.replace(rows)
  for (let turn = 0; turn < 1500; turn++) {
    if (turn % 100 === 0) {
      rows = [...rows.slice(5), ...rows.slice(0, 5)]
      geometry.replace(rows)
      origin = random() * 30; gap = random() * 4
      geometry.spacing(origin, gap)
    }
    const index = Math.floor(random() * rows.length), height = random() * 120
    rows[index] = { ...rows[index], height }
    geometry.resize(rows[index].id, height)
    let top = origin
    const positioned = rows.map(row => { const at = { ...row, top }; top += row.height + gap; return at })
    const scrollTop = random() * top
    const anchor = positioned.find(row => row.top + row.height > scrollTop)
    expect(geometry.anchor(scrollTop)).toEqual(anchor ? { id: anchor.id, offset: anchor.top - scrollTop } : null)
    expect(geometry.top(rows[index].id)).toBeCloseTo(positioned[index].top, 8)
    if (turn % 150 === 0) {
      rows = [{ id: `added-${turn}`, height: 50.5 }, ...rows.slice(0, 239)]
      geometry.replace(rows)
    }
  }
})
