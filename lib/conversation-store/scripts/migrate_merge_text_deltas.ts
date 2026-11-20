import { DatabaseSync } from "node:sqlite"
import { mkdirSync, readdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"

type Row = {
  row_position: number | bigint
  kind: string
  sequence: string
  timestamp_ms: string
  source: string
  level: number
  type: string
  references_json: string
  data_json: string
  command_id: string | null
  state: string | null
  result_json: string | null
  protocol_version: number | null
  exit_code: number | null
}

type JsonObject = Record<string, unknown>
type Choice = { index?: number; delta?: JsonObject; finish_reason?: unknown }
type Packet = JsonObject & { choices?: Choice[] }
type TargetKind = "reasoning" | "content"

type TargetRow = {
  rowIndex: number
  row: Row
  data: JsonObject
  packet: Packet
  choice: Choice
  kind: TargetKind
}

type Segment = {
  key: string
  rowIndexes: number[]
  targets: TargetRow[]
}

function objectValue(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null
}

function streamId(row: Row): string | null {
  const references = JSON.parse(row.references_json) as Array<{ type?: unknown; value?: unknown }>
  for (const reference of references) {
    if (reference?.type === "stream_id" && typeof reference.value === "string") return reference.value
  }
  return null
}

function providerKey(row: Row, data: JsonObject): string | null {
  const phase = typeof data.phase === "string" ? data.phase : null
  const stream = streamId(row)
  return phase !== null && stream !== null ? `${phase}\u0000${stream}` : null
}

function packetFromData(data: JsonObject): Packet | null {
  if (typeof data.raw !== "string" || data.raw === "[DONE]") return null
  const packet = objectValue(JSON.parse(data.raw))
  return packet as Packet | null
}

function classifyTarget(packet: Packet): { kind: TargetKind; choice: Choice } | null {
  if (!Array.isArray(packet.choices) || packet.choices.length !== 1) return null
  const choice = packet.choices[0]!
  const delta = objectValue(choice.delta)
  if (delta === null) return null
  const hasContent = typeof delta.content === "string"
  const hasReasoning = typeof delta.reasoning === "string" || typeof delta.reasoning_content === "string"
  if (!hasContent && !hasReasoning) return null
  if (hasContent && hasReasoning) throw new Error("A provider delta contains both content and reasoning")
  if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
    throw new Error("A text provider delta also contains finish_reason")
  }
  const allowed = hasContent
    ? new Set(["content"])
    : new Set(["reasoning", "reasoning_content", "reasoning_details"])
  const extra = Object.keys(delta).filter((key) => !allowed.has(key))
  if (extra.length > 0) throw new Error(`A text provider delta contains extra fields: ${extra.join(", ")}`)
  return { kind: hasContent ? "content" : "reasoning", choice }
}

function cloneRow(row: Row): Row {
  return { ...row }
}

function syntheticTarget(targets: TargetRow[], kind: TargetKind): Row {
  const first = targets[0]!
  const packet = structuredClone(first.packet)
  const firstChoice = first.choice
  const delta: JsonObject = {}

  if (kind === "content") {
    delta.content = targets.map((target) => {
      const value = objectValue(target.choice.delta)?.content
      return typeof value === "string" ? value : ""
    }).join("")
  } else {
    const reasoning = targets.map((target) => {
      const value = objectValue(target.choice.delta)?.reasoning
      return typeof value === "string" ? value : ""
    }).join("")
    const reasoningContent = targets.map((target) => {
      const value = objectValue(target.choice.delta)?.reasoning_content
      return typeof value === "string" ? value : ""
    }).join("")
    const details = targets.flatMap((target) => {
      const value = objectValue(target.choice.delta)?.reasoning_details
      return Array.isArray(value) ? value : []
    })
    if (reasoning.length > 0 || targets.some((target) => "reasoning" in (objectValue(target.choice.delta) ?? {}))) {
      delta.reasoning = reasoning
    }
    if (reasoningContent.length > 0 || targets.some((target) => "reasoning_content" in (objectValue(target.choice.delta) ?? {}))) {
      delta.reasoning_content = reasoningContent
    }
    if (details.length > 0) delta.reasoning_details = details
  }

  packet.choices = [{
    ...firstChoice,
    delta,
    finish_reason: null,
  }]
  const data = structuredClone(first.data)
  data.raw = JSON.stringify(packet)
  const row = cloneRow(first.row)
  row.data_json = JSON.stringify(data)
  return row
}

function providerText(row: Row): { content: string; reasoning: string; reasoning_content: string } {
  if (row.source !== "provider" || row.type !== "data") return { content: "", reasoning: "", reasoning_content: "" }
  const data = objectValue(JSON.parse(row.data_json))
  if (data === null) return { content: "", reasoning: "", reasoning_content: "" }
  const packet = packetFromData(data)
  if (packet === null || !Array.isArray(packet.choices)) return { content: "", reasoning: "", reasoning_content: "" }
  let content = ""
  let reasoning = ""
  let reasoningContent = ""
  for (const choice of packet.choices) {
    const delta = objectValue(choice.delta)
    if (delta === null) continue
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning
    if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content
  }
  return { content, reasoning, reasoning_content: reasoningContent }
}

function segmentText(rows: Row[]): Array<{ key: string; content: string; reasoning: string; reasoning_content: string }> {
  const active = new Map<string, { key: string; content: string; reasoning: string; reasoning_content: string }>()
  const finished: Array<{ key: string; content: string; reasoning: string; reasoning_content: string }> = []
  for (const row of rows) {
    if (row.source !== "provider") continue
    const data = objectValue(JSON.parse(row.data_json))
    if (data === null) continue
    const key = providerKey(row, data)
    if (key === null) continue
    if (row.type === "data") {
      let current = active.get(key)
      if (current === undefined) {
        current = { key, content: "", reasoning: "", reasoning_content: "" }
        active.set(key, current)
      }
      const text = providerText(row)
      current.content += text.content
      current.reasoning += text.reasoning
      current.reasoning_content += text.reasoning_content
    } else if (row.type === "finished") {
      const current = active.get(key)
      if (current !== undefined) {
        finished.push(current)
        active.delete(key)
      }
    }
  }
  for (const current of active.values()) finished.push(current)
  return finished
}

function transform(rows: Row[]): { rows: Row[]; segments: number; removed: number; contentRows: number; reasoningRows: number } {
  const active = new Map<string, Segment>()
  const segments: Segment[] = []

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    if (row.source !== "provider") continue
    const data = objectValue(JSON.parse(row.data_json))
    if (data === null) continue
    const key = providerKey(row, data)
    if (key === null) continue

    if (row.type === "data") {
      let segment = active.get(key)
      if (segment === undefined) {
        segment = { key, rowIndexes: [], targets: [] }
        active.set(key, segment)
      }
      segment.rowIndexes.push(index)
      const packet = packetFromData(data)
      if (packet !== null) {
        const target = classifyTarget(packet)
        if (target !== null) segment.targets.push({ rowIndex: index, row, data, packet, choice: target.choice, kind: target.kind })
      }
      continue
    }

    if (row.type === "finished") {
      const segment = active.get(key)
      if (segment !== undefined) {
        segments.push(segment)
        active.delete(key)
      }
    }
  }

  const danglingTargets = [...active.values()].filter((segment) => segment.targets.length > 0)
  if (danglingTargets.length > 0) {
    throw new Error(`Found ${danglingTargets.length} unfinished provider segment(s) containing text deltas`)
  }

  const replacements = new Map<number, Row | null>()
  let contentRows = 0
  let reasoningRows = 0

  for (const segment of segments) {
    for (const kind of ["reasoning", "content"] as const) {
      const targets = segment.targets.filter((target) => target.kind === kind)
      if (targets.length === 0) continue
      replacements.set(targets[0]!.rowIndex, syntheticTarget(targets, kind))
      for (const target of targets.slice(1)) replacements.set(target.rowIndex, null)
      if (kind === "content") contentRows += 1
      else reasoningRows += 1
    }
  }

  const transformed = rows.flatMap((row, index) => {
    if (!replacements.has(index)) return [cloneRow(row)]
    const replacement = replacements.get(index)
    return replacement === null ? [] : [replacement]
  })

  const nextDelta = new Map<string, number>()
  for (const row of transformed) {
    if (row.source !== "provider") continue
    const data = objectValue(JSON.parse(row.data_json))
    if (data === null) continue
    const key = providerKey(row, data)
    if (key === null) continue
    if (row.type === "data") {
      const sequence = nextDelta.get(key) ?? 0
      if ("delta_sequence" in data) {
        data.delta_sequence = sequence
        row.data_json = JSON.stringify(data)
      }
      nextDelta.set(key, sequence + 1)
    } else if (row.type === "finished") {
      nextDelta.delete(key)
    }
  }

  const beforeText = segmentText(rows)
  const afterText = segmentText(transformed)
  if (JSON.stringify(beforeText) !== JSON.stringify(afterText)) {
    throw new Error("Provider content/reasoning changed inside at least one provider segment during migration")
  }

  let position = 1n
  for (const row of transformed) {
    row.row_position = position
    position += 1n
  }

  return {
    rows: transformed,
    segments: segments.filter((segment) => segment.targets.length > 0).length,
    removed: rows.length - transformed.length,
    contentRows,
    reasoningRows,
  }
}

function databaseRows(db: DatabaseSync): Row[] {
  const query = db.prepare(`
    SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
           references_json, data_json, command_id, state, result_json,
           protocol_version, exit_code
    FROM events
    ORDER BY row_position
  `)
  return query.all() as Row[]
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function writeRows(db: DatabaseSync, rows: Row[]): void {
  const insert = db.prepare(`
    INSERT INTO events (
      row_position, kind, sequence, timestamp_ms, source, level, type,
      references_json, data_json, command_id, state, result_json,
      protocol_version, exit_code
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  db.exec("BEGIN IMMEDIATE")
  try {
    db.exec("DELETE FROM events")
    for (const row of rows) {
      insert.run(
        row.row_position,
        row.kind,
        row.sequence,
        row.timestamp_ms,
        row.source,
        row.level,
        row.type,
        row.references_json,
        row.data_json,
        row.command_id,
        row.state,
        row.result_json,
        row.protocol_version,
        row.exit_code,
      )
    }
    db.exec("COMMIT")
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {}
    throw error
  }
}

const root = "D:/hhdatabse"
const apply = process.argv.includes("--apply")
const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")
const backupRoot = join(root, `_migration_backup_${stamp}`)
if (apply) mkdirSync(backupRoot, { recursive: true })

const databasePaths = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_migration_backup_"))
  .map((entry) => join(root, entry.name, "conversation.db"))

for (const path of databasePaths) {
  const db = new DatabaseSync(path)
  try {
    const beforeRows = databaseRows(db)
    const migration = transform(beforeRows)
    console.log(JSON.stringify({
      database: path,
      before_rows: beforeRows.length,
      after_rows: migration.rows.length,
      removed_rows: migration.removed,
      migrated_segments: migration.segments,
      content_rows: migration.contentRows,
      reasoning_rows: migration.reasoningRows,
      apply,
    }))

    if (!apply) continue
    const conversationId = basename(dirname(path))
    const backup = join(backupRoot, `${conversationId}.conversation.db`)
    db.exec(`VACUUM INTO ${sqlString(backup.replaceAll("\\", "/"))}`)
    writeRows(db, migration.rows)
    const afterRows = databaseRows(db)
    const verified = transform(afterRows)
    if (verified.removed !== 0 || afterRows.length !== migration.rows.length) {
      throw new Error(`Post-migration verification failed for ${path}`)
    }
  } finally {
    db.close()
  }
}

if (apply) console.log(JSON.stringify({ backup_directory: backupRoot }))
