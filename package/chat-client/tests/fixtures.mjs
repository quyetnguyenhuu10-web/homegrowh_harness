/** Minimal non-React consumer buffer. Production may supply any buffer with these semantics. */
export function renderBuffer() {
  let rows = []
  const merge = (incoming, prepend = false) => {
    const added = []
    for (const row of incoming) {
      const index = rows.findIndex(old => row.id && old.id === row.id)
      if (index >= 0) rows[index] = JSON.stringify(rows[index]) === JSON.stringify(row) ? rows[index] : row
      else {
        const duplicate = added.findIndex(old => row.id && old.id === row.id)
        if (duplicate >= 0) added[duplicate] = row
        else added.push(row)
      }
    }
    rows = prepend ? [...added, ...rows] : [...rows, ...added]
  }
  return {
    snapshot: () => [...rows],
    push(row) { if (row.type !== "error_banner") merge([row]) },
    append(items) { merge(items) }, prepend(items) { merge(items, true) },
    update(id, row) { const index = rows.findIndex(old => old.id === id); if (index < 0) return false; rows[index] = row; return true },
    trimStart(count) { rows.splice(0, count) }, trimEnd(count) { rows.splice(Math.max(0, rows.length - count), count) },
    clear() { rows = [] },
    batch(mutations) {
      for (const change of mutations) {
        if (change.type === "clear") this.clear()
        else if (change.type === "append") this.append(change.items)
        else if (change.type === "prepend") this.prepend(change.items)
        else if (change.type === "update") this.update(change.id, change.item)
        else if (change.type === "trim_start") this.trimStart(change.count)
        else if (change.type === "trim_end") this.trimEnd(change.count)
      }
    },
  }
}
export const reply = (id, content = id) => ({ type: "reply", id, content })
export const render = (items, conversationId = "a", viewId = "v") =>
  ({ type: "render", conversationId, viewId, change: { type: "append", items } })
export const snapshot = (rows = [], extra = {}) =>
  ({ conversationId: "a", viewId: "v", rows, activities: [], atTail: true, ...extra })
export function storage() {
  const entries = new Map()
  return { getItem: key => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value) }, entries }
}
export const tick = () => new Promise(resolve => setImmediate(resolve))
