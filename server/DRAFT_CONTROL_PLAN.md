# Slice 9 — Gateway P1 Draft queue/remove transport (text-only)

Follow `skill/implention/SKILL.md`. Baseline: managed Backend owner guard,
Backend 36/36, Gateway 56/56, Server 73/73, strict source-boundary 0.
Retain canonical Chat Workspace Backend Session engine and current UI.

## Scope

The Backend already implements native `queue_draft`, `edit_draft`,
`remove_draft`, `confirm_draft`, `draft_queue_list`. Gateway currently
exposes only `edit_draft` P1 and rejects the other three. This slice adds
only **`queue_draft` and `remove_draft`** as authenticated, durable P1 commands
over the same four-hop journal; no new non-native state machine.

### 9A — package/harness-gateway/ (independently testable)

Extend ClientCommand/BackendPort and strict canonical normalization:

- `{method:"queue_draft",conversationId,input:{id,conversationId,text}}`,
  backend DesktopRequest `{method:"queue_draft",input:{id,conversationId,text}}`;
  exact fields only, max 256 UTF-8 bytes draft ID, 64KiB UTF-8 text,
  nonempty trim, no NUL, no images, mcpMentions, model items, or
  client-supplied scope/priority. JSON digest stable; reject unpaired
  UTF-16 before journal.
- `{method:"remove_draft",conversationId,draftId}`; backend DesktopRequest
  exact method/conversationId/draftId. Require bounded ID.
- Queue native receipt must match exact
  `{type:"intervention",id,conversationId,text,status:"queued"}`; this is
  only "draft queued", **not** a native submitted Send.
- Remove native receipt must be **exact** `{removed:true}` (anything else
  ambiguous/rejected according to proven native semantics). This is "draft
  removed", never Session finalization.
- P1 `intervention` lane both app→Gateway and Gateway→Backend; Stop P0
  still overtakes, Pause P2 and Send P3 below it; FIFO within same P1
  lane, no skipping predecessors.
- After lost HTTP reply or crash, durable `processing/unresolved` and
  **NO automatic reissue**; a different outer requestId has no universal
  per-draft durable fence and MUST NOT be advertised as exactly-once.
  The native queue is RAM-bound, not durable across Backend restart.
- Preserve exact HHError provenance; do not map unknown transport error
  to definitive "not queued/removed". No fabricated return-path events.

### 9B — server/src/app.public.ts and private HTTP ingress (prime)

Validate exact command shape twice (HTTP boundary and server app);
authenticate userId/clientId/conversation, forbid route/backend/priority
from body, return 202 queued with P1, then unchanged scheduler/receipt path.
Managed backend owner token is supplied only by trusted Server runner.
Do not expose Draft direct HTTP without a Gateway journal.

### 9C — Proof and next step

- Strict no/wrong principal, duplicate/truncated/mismatched commands, Send
  fields rejected. HTTP admission 202 distinct from backend applied.
- Gateway priority P0 Stop > P1 queue/edit/remove > P2 Pause > P3 Send.
- 128 queued Draft IDs only backend capacity; HTTP payload budget and
  event fanout prove no synthetic draft accepted/submitted.
- Lost native reply ⇒ processing/unresolved after SQLite reopen,
  no side-effect replay. Repeated same requestId and body ⇒ existing;
  changed body/owner ID rejects.
- Native canonical Backend `/api` managed header test for queue/remove
  may reject with native state_error if no active Session; do NOT forge an
  active Session or infer it was applied from a network receipt.
- Tests: Gateway, Server, Backend regression, TypeScript/oxlint,
  strict source-boundary zero.

**Explicit non-goals:** `confirm_draft` is a separate native Session
enqueue transition and requires durable Draft-ID ownership/inclusion
evidence before cross-device exposure. `draft_queue_list` and
`composer_snapshot` remain server-scoped read-only candidates needing
per-device view authorization; `open/resync/page` still require
authenticated view registry and history paging. Images/rich Composer,
TLS/OAuth/multi-user database isolation and desktop Host cutover remain
future work.

## Kết quả Slice 9A–9C

- **9A Gateway PASS:** `@hh/harness-gateway` thêm đúng hai
  ClientCommand `queue_draft`/`remove_draft`, BackendPort tùy chọn
  `queueDraft`/`removeDraft` và adapter POST native DesktopRequest
  đúng shape. Hai lệnh ở **P1 intervention**, cùng lane với
  `edit_draft`, bảo toàn FIFO; Stop P0 vẫn vượt, Pause P2 và Send P3
  thấp hơn. Queue cần native receipt đúng 5 trường
  `{type:"intervention",id,conversationId,text,status:"queued"}`;
  remove cần đúng `{removed:true}`. Không tạo event Native
  Session finalized hoặc inclusion proof giả.
- **9B Server PASS:** `server/src/app.public.ts` kiểm exact fields,
  principal, Draft ID ≤256 UTF-8 byte, text không rỗng ≤65536 UTF-8
  byte, không NUL/unpaired surrogate. `private_http.public.ts`
  chặn sớm ở HTTP, giữ hạn request body mặc định ≤64 KiB.
  Đồng thời sửa lỗi kiểm tra surrogate cao ở cuối chuỗi Send V0.
  Không cho client khai backend/priority/user.
- **9C kiểm chứng:** Gateway **67/67 PASS** (11 test mới),
  stress **2/2 PASS** gồm 2.000 lượt 4-hop cũ và 128 chu kỳ
  queue/remove (256 lệnh), Server **76/76 PASS** gồm 3 bài mới.
  Lost ACK vẫn `processing/unresolved` sau SQLite reopen, không
  replay native; cùng requestId/body trả `existing`.
- **Còn lại:** Backend Draft queue ở RAM, tối đa 128 queued IDs;
  hai outer request IDs khác nhau dùng cùng draftId chưa có
  durable Draft-ID fence. `confirm_draft` đưa vào Native Session,
  phải có authoritative inclusion proof và ownership trước
  khi mở cho nhiều client; History/`resync/page` còn thiếu
  per-device view ACL. Không thay Host UI.
