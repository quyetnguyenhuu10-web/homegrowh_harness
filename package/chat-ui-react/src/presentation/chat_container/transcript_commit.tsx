import { Component, type ReactNode } from "react"
import type { ChatRenderItem } from "./types.contract.js";

type Props<T> = {
  rows: readonly ChatRenderItem[]
  capture: () => T | null
  committed: (snapshot: T) => void
  children: ReactNode
}

/** Hooks cannot read the old DOM during React's before-mutation phase.
 * This boundary renders no extra element and hands the snapshot back before
 * the ancestor controller's layout effect measures/restores the new DOM. */
export class TranscriptCommitBoundary<T> extends Component<Props<T>, Record<string, never>, T | null> {
  getSnapshotBeforeUpdate(previous: Readonly<Props<T>>): T | null {
    return previous.rows !== this.props.rows ? this.props.capture() : null
  }
  componentDidUpdate(_previous: Readonly<Props<T>>, _state: Readonly<Record<string, never>>, snapshot: T | null) {
    if (snapshot !== null) this.props.committed(snapshot)
  }
  render() { return this.props.children }
}
