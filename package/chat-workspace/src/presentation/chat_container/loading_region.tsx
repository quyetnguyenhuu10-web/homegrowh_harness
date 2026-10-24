import { Component, Suspense, type ReactNode } from "react"
import { normalize_error, type HHError } from "@hh/error-contract"

type Props = { children: ReactNode; fallback: ReactNode; onError?: (error: HHError) => void }

/** A failed UI chunk ends its own skeleton and preserves the original error. */
export class LoadingRegion extends Component<Props, { failure: HHError | null }> {
  state: { failure: HHError | null } = { failure: null }
  static getDerivedStateFromError(cause: unknown) {
    return { failure: normalize_error(cause, { source: "ui", operation: "load_region" }) }
  }
  componentDidCatch(cause: unknown) {
    this.props.onError?.(normalize_error(cause, { source: "ui", operation: "load_region" }))
  }
  render() {
    const failure = this.state.failure
    if (failure) return <div className="hh-loading-error" role="alert">
      <p>{failure.message}</p><details><summary>Chi tiết lỗi</summary><pre>{JSON.stringify(failure, null, 2)}</pre></details>
    </div>
    return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>
  }
}
