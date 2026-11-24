# K018 C002 independent scope 2 — ConversationViews / TimelineWindow

Disposition: strict differential FAIL (7/11 exact ordered cases); 2 demonstrated original defects, 1 platform diagnostic delta, 1 async scheduling delta. No blanket PASS. No production integration claim.

Source revision 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4. Original createChatConversationViews imported directly; scoped Node resolver resolves actual viewport.public.ts and error.ts. Actual Rust ConversationViews public request/on_event with its existing TimelineWindow. External ports controlled by independent adapters; no Root implementation or fabricated terminal success. Private fixtures frozen before target read (SHA256 B7995FDB60F7A8732C8B34B0493A82FCFEE41E138BFA3469B151B5DA3616C8FA). No production or locked source/test edits; no commit.
 
Commands: node source.mjs exit 0 (11 scenarios); cargo run --offline exit 0 (11 scenarios, separate crate, lock seeded from target); node compare.mjs exit 1 (raw divergences). Source/target each 106 port calls, 99 notifications, 51 receipts, 256 combined records. All 11 call sequences match; notifications 9/11; receipts 10/11; combined 7/11. Actual gate arrival/release through JS promises and Rust oneshot; Rust recovery waits real notify or final controlled port acknowledgement on current-thread runtime, no polling loop. Source drains finite microtasks using setImmediate. 

Coverage: durable/live overlay, file row replace/insert, visible update, invalid and positive receipt, historical seal, duplicate/primary/secondary ownership, wrong identity, older/newer 120/240 window/resync, invalid page, terminal activity fence and last64, delete, single-flight recovery skipping Undo, full nested error, delete during recovery, released open/duplicate and resync while gated. 

Raw divergence classifications:
- Paging: receipt error diagnostic data[0] JS stack vs Rust empty data. All source/operation/type/message and other fields equal. No JS stack equality claim; semantic validation parity.
- Recovery: cross-channel combined index 7 differs (JS starts history read before forwarding send_persisted, Rust forwards first and spawned task starts history read after). Port calls, renderer notifications and request receipts individually equal; single-flight confirmed. Scheduling delta retained; no proof of equivalence for consumers depending on cross-port start order.
- Recovery error: same scheduling delta; first notification error cause source differs. Original loses structured source, type, diagnostic data, and nested cause; target preserves exact injected cause as required by ERROR_SCHEMA. Proven original defect; raw divergence retained.
- Delete race: same scheduling delta; source late recovery inserts stale duration into live map after delete, subsequent reopened view publishes it. Rust generation fence suppresses it, reopened view empty. Proven source late-deletion defect; no stale publication in this case. 

Post-run 34/34 target pins, 28/28 input pins unchanged; git diff HEAD of actual source views, viewport, error, paging limits exits 0. Target lock SHA 1578387BF9A31256766FC6CE5C31413CE42B4328C9E1DAF8C8047C017B427C8B, request SHA 9088E31466FDA5A0AAA9CA6561BC4530038C20B7EB1F87E88B7D9217A6529D17. Source viewport SHA BB39AC657C04C00B8873F17547CDF10D4882ECCC6FC44DB7BBCEE0DF1E89DFDB. 

Artifacts (private; no fixture disclosure to implementer):
- source-trace.json SHA256 29847034E27CFE19D14D91DBC4E8E842F8F3496FC1862B069B966B2C88411D56
- rust-trace.json SHA256 422983B74B6C10D44F4829E2698A65CAF5694C9F779C41511856C296E8710865
- diff.json SHA256 98B25AE4D285398C4BC9E2082C591AB35E9167BE22458944E2A3731DB6E83D68

Gaps: no exhaustive raw malformed DTO admission, >256 seal batch or 8192 cache eviction, cancellation of dropped requester, full concurrent stress, all event forwarding names, external production composition, real Root/Native/DB evidence. Gated races establish lock not held across exercised awaits (release/delete/duplicate proceed), not universal deadlock freedom. No global G5/G6 acceptance.
