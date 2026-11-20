/** Stamp the Send owner before an event enters either live RAM or SQLite.
 * The dispatcher also enforces this identity at the durable delivery boundary.
 */
export function ownedSessionEvent<Event extends {
  references: readonly { type: string; value: string }[]
}>(event: Event, sendId: string) {
  return { ...event, references: [
    ...event.references.filter(reference => reference.type !== "desktop_run_id"),
    { type: "desktop_run_id", value: sendId },
  ] }
}
