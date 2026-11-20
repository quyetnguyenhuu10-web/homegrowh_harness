/** Preserve the original sweep-math module and exported constants/functions. */
export { RUNNING_SWEEP_MS, FINISH_SWEEP_MS, sweepPlaybackRate,
  runningSweepPlaybackRate, finishSweepPlaybackRate, remainingSweepMs }
  from "./sweep_velocity.shared_leaf.js"
export type { SweepGeometry } from "./sweep_velocity.contract.js"
