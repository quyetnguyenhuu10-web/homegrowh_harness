import { test } from "bun:test"
import { expect } from "bun:test"
import type { EmbeddedViewContext, OverviewSummary } from "../../../package/desktop_protocol/src/protocol.contract.js"
import type { GitOverviewSummary } from "../src/i18n/overview.contract.js"
import type { GitPanelMountContext } from "../src/panel/embedded.contract.js"

// The production Git payload is deliberately narrower than the Host's
// accepted OverviewSummary. Typecheck this real callback boundary in both
// directions to catch renamed or widened fields before a bundle is shipped.
type Assert<T extends true> = T
type GitPayloadAcceptedByHost = Assert<GitOverviewSummary extends OverviewSummary ? true : false>
type GitReadyDiffAcceptedByGit = Assert<Extract<OverviewSummary, { state: "ready"; kind: "diff" }> extends GitOverviewSummary ? true : false>
type GitProgressAcceptedByGit = Assert<Extract<OverviewSummary, { state: "loading" | "unavailable" | "error" }> extends GitOverviewSummary ? true : false>
type HostContextAcceptedByGit = Assert<EmbeddedViewContext extends GitPanelMountContext ? true : false>
const compatibility: [GitPayloadAcceptedByHost, GitReadyDiffAcceptedByGit, GitProgressAcceptedByGit, HostContextAcceptedByGit] = [true, true, true, true]

test("Git Overview publishes a structurally compatible Host payload", () => {
  expect(compatibility).toEqual([true, true, true, true])
})
