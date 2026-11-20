import { Component, Suspense, type ReactNode } from "react"
import { displayErrorMessage } from "../display_error.shared_leaf.js"

type Props = { children: ReactNode; fallback: ReactNode; onError?: (cause: unknown) => void }

/** A failed UI chunk ends its own skeleton and preserves the original error. */
export class LoadingRegion extends Component<Props, { failure: unknown | null }> {
  state: { failure: unknown | null } = { failure: null }
  static getDerivedStateFromError(cause: unknown) {
    return { failure: cause }
  }
  componentDidCatch(cause: unknown) {
    this.props.onError?.(cause)
  }
  render() {
    const failure = this.state.failure
    if (failure) return <div className="hh-loading-error" role="alert">
      <p>{displayErrorMessage(failure)}</p>
      <details><summary>Chi tiết lỗi</summary><pre>{JSON.stringify(failure instanceof Error
        ? { name: failure.name, message: failure.message, stack: failure.stack } : failure, null, 2)}</pre></details>
    </div>
    return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>
  }
}
