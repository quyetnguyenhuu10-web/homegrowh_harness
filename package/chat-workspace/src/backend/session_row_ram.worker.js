import { parentPort, threadId } from "node:worker_threads"

if (!parentPort) throw Error("Session row worker requires a worker_threads parent")

// Row payloads, identities, positions, ordinals and native Session touches
// exist exclusively in this worker. The router only knows owner -> worker.
const owners = new Map()
const ordinaryRow = row => {
  const { activeSessionId: _active, ...rest } = row
  return rest
}
const storeFor = owner => {
  let store = owners.get(owner)
  if (!store) {
    store = { timeline: [], positions: new Map(), ordinals: new Map(), active: null }
    owners.set(owner, store)
  }
  return store
}
const reindex = store => {
  store.positions.clear()
  store.timeline.forEach((row, index) => { if (row.id) store.positions.set(row.id, index) })
}
const operations = {
  begin({ owner, sendId }) {
    const store = storeFor(owner)
    if (store.active) throw Error("Active Session already owns this conversation")
    store.active = { sendId, touched: new Set() }
  },
  remember({ owner, row }) {
    if (!row.id) return row
    const store = storeFor(owner)
    const current = store.active ? { ...row, activeSessionId: store.active.sendId } : ordinaryRow(row)
    const index = store.positions.get(row.id)
    if (index === undefined) {
      store.positions.set(row.id, store.timeline.length)
      store.timeline.push(current)
    } else store.timeline[index] = current
    if (store.active) store.active.touched.add(row.id)
    return current
  },
  get({ owner, id }) {
    const store = storeFor(owner)
    const index = store.positions.get(id)
    return index === undefined ? undefined : store.timeline[index]
  },
  has({ owner, id }) { return storeFor(owner).positions.has(id) },
  rows({ owner }) { return storeFor(owner).timeline.slice() },
  activeRows({ owner }) {
    const store = storeFor(owner)
    return store.active ? store.timeline.filter(row => row.id && store.active.touched.has(row.id)) : []
  },
  restoreRows({ owner, history, direction = "latest", ordinals }) {
    const store = storeFor(owner)
    if (ordinals && (ordinals.length !== history.length
      || ordinals.some(value => typeof value !== "bigint" || value < 0n)))
      throw Error("Invalid display cache ordinals")
    const incoming = history.flatMap((row, index) => row.id
      ? [{ row, ordinal: ordinals?.[index] }] : [])
    if (!incoming.length) return
    for (const item of incoming) if (item.ordinal !== undefined)
      store.ordinals.set(item.row.id, item.ordinal)
    const nextKnown = Array(incoming.length)
    let next
    for (let i = incoming.length - 1; i >= 0; i--) {
      nextKnown[i] = next
      const index = store.positions.get(incoming[i].row.id)
      if (index !== undefined) next = index
    }
    const gaps = new Map()
    const seen = new Set()
    let previous
    for (let i = 0; i < incoming.length; i++) {
      const { row, ordinal } = incoming[i]
      if (!row.id || seen.has(row.id)) continue
      seen.add(row.id)
      const existing = store.positions.get(row.id)
      if (existing !== undefined) { previous = existing; continue }
      let position = nextKnown[i] ?? (previous === undefined
        ? direction === "newer" ? store.timeline.length : 0
        : previous + 1)
      if (nextKnown[i] === undefined && previous === undefined && ordinal !== undefined) {
        for (let index = 0; index < store.timeline.length; index++) {
          const known = store.ordinals.get(store.timeline[index].id ?? "")
          if (known !== undefined && known > ordinal) { position = index; break }
          if (known !== undefined && known <= ordinal) position = index + 1
        }
      }
      const group = gaps.get(position) ?? []
      group.push(ordinaryRow(row))
      gaps.set(position, group)
    }
    if (!gaps.size) return
    const merged = []
    for (let i = 0; i <= store.timeline.length; i++) {
      merged.push(...(gaps.get(i) ?? []))
      if (i < store.timeline.length) merged.push(store.timeline[i])
    }
    store.timeline = merged
    reindex(store)
  },
  handoff({ owner, sendId }) {
    const store = storeFor(owner)
    if (!store.active || store.active.sendId !== sendId)
      throw Error("Session RAM handoff identity mismatch")
    const handed = []
    for (const id of store.active.touched) {
      const index = store.positions.get(id)
      if (index === undefined) continue
      const row = ordinaryRow(store.timeline[index])
      store.timeline[index] = row
      handed.push(row)
    }
    store.active = null
    return handed
  },
  forget({ owner }) { owners.delete(owner) },
  inspect() { return { threadId, ownerCount: owners.size } },
}

parentPort.on("message", request => {
  const { id, operation, args } = request
  try {
    const handler = operations[operation]
    if (typeof handler !== "function") throw Error("Unknown Session row worker operation")
    parentPort.postMessage({ id, ok: true, value: handler(args) })
  } catch (cause) {
    parentPort.postMessage({ id, ok: false, failure: {
      source: "chat_workspace", operation,
      type: "worker_error", message: cause instanceof Error ? cause.message : String(cause),
      data: [{ threadId }], causes: [],
    } })
  }
})
