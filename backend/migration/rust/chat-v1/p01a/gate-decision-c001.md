# CHAT-P01A — C001 gate decision (immutable result)
Source d80794a49294935bea0d372989e49ffdb3ca5933; K001 and Test Request C001 lock SHA256 3698fd6d5f4972c584c6d140771c645f958d9eb7948c34058dd6dc7966a546a1.
Independent verifier worker-3, run 720fc350-507b-48ad-a856-5ea93b884661; original C worktree rust-chat/p01a-verifier-c001. Node v24.19.0/esbuild 0.28.2. A checked actual counts, exit, first divergence, source lock and evidence hashes.
## Result
G0 source scope and reproducible executable baseline available; G1 knowledge needs correction (T6); G2 FAIL; G3/G4/G5/G6 NOT RUN. Parent Chat gates unchanged. Existing 8 tests pass incl real loopback Send; 28/29 private cases pass; total 36/37 pass, 1 fail, no skip. All 19 operations exercised. No claim all T6 subcases reached. No implementation B or Rust started.
First launch exit 1 before oracle due esbuild nested output path; path-only correction executed same generated four test bundles once; no fixture/test/expected edits. Actual oracle exit 1. Source 14/14 pinned inputs unchanged before/after.
## Source defect classification
Root endpoint client events(), lines 114–121: non-OK response.json() consumes/locks body; when error not valid HHError, control reaches response.body.cancel(), which rejects with ERR_INVALID_STATE TypeError before intended protocol_error HHError. Reproduced under Node 24, not an implementation candidate regression. This is a real source error-contract violation, not an expected to relax. Do not promote raw TypeError as KEEP. Preserve original source and C001 failure. Details of held-out remain C-private.
Proposed narrowly scoped source repair: p01a/source-fix-proposed.patch, NOT APPLIED. Skip cancellation when body already locked/consumed; retain existing error, status, and streaming behavior. Requires source-owner acceptance and a new pinned source revision to establish corrected baseline, not rewriting C001 expected. No rerun in C001. If user elects direct Rust despite G2/G3, record explicit waiver and limitations; still test desired HHError behavior in Rust. Do not declare a repaired source or port complete from proposal alone.
## Evidence references (private C worktree)
D:/homegrowh_harness/.local/worktrees/chat-p01a-c001/backend/migration/rust/chat-v1/verifier-private-p01a-c001/
- actual.evidence.json SHA256 15ef66b7125b681d75e68081dfca7458bfead114b9be7b9982e1318a44dc4fff
- actual.stdout.tap SHA256 14bde60dc082a6f28c9147cdcf03aa52fbccc3a4413e2b5c66e389349c9f622a
- freeze.json SHA256 9e7db20b260f9fb6029bde8de5bbfdb1544a437ae16219c9b8afec6280395217
- initial stderr.log SHA256 5e8b17cd7afb89660a77277512c165ae3f0f39db9a3a803bab7902c708bfe760
B001 clean source worktree remains reserved; no handoff to B because G2 failed.

