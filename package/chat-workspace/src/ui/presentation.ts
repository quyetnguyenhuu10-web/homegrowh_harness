/** Application image-row ownership policy. No SDK or renderer runtime is
 * imported by this private function: the Public application supplies the
 * canonical image handle factory, preserving its state machine unchanged.
 */
export function attachImageHandle<Row extends { id: string }, Handle>(
  create: (owner: string, run: string, itemId: string,
    publish: (row: Row, initial: boolean) => void) => Handle,
  buffer: {
    snapshot(): readonly { id?: string }[]
    push(row: Row): unknown
    update(id: string, row: Row): unknown
  },
  owner: string, run: string, itemId: string,
): Handle {
  return create(owner, run, itemId, (row, initial) => {
    if (initial) {
      if (buffer.snapshot().some(existing => existing.id === row.id)) throw {
        source: "chat_workspace", operation: "create_image_handle", type: "validation_error",
        message: "Image generation row ID already exists", data: [{ id: row.id }], causes: [],
      }
      buffer.push(row)
    } else buffer.update(row.id, row)
  })
}
