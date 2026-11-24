# K019 C001 independent worker 3 — local config, permission catalog, Session model and static configuration

**Disposition: raw differential FAIL, 24/40 exact.** Source revision 6b47e41e8e0de7d00a7c2558a8b8a5032b44dbd4, branch rust-chat/batch-k019-c001. Both pre/post pin checks match all 33 input and 44 target SHA256s. Actual original modules were imported from the fresh worktree (not reconstructed); actual Rust public owners called through a separate dependent crate. No locked source edits, Root implementation reads, HTTP reruns, commits or polling behavior. No global gate acceptance.

## Results
| Owner | Cases | Exact | Raw differences |
|---|---:|---:|---:|
| Local config | 14 | 7 | 7 |
| Permission catalog | 11 | 9 | 2 |
| Session list_models | 4 | 1 | 3 |
| Session get_active_model | 2 | 1 | 1 |
| Session set_active_model | 4 | 3 | 1 |
| Session map_static_config | 5 | 3 | 2 |
| Total | 40 | 24 | 16 |

Local config: all 14 filesystem side-effect observations equal; all ten failures leave both candidate storage directories absent. Four successful DTOs differ in public path strings: Rust workspaceConfigPath and non-overridden runtimePath/protocolPath/mcpConfigPath retain a forward slash inside Windows paths, whereas Node resolves them with backslashes. First divergence local/discovered, workspaceConfigPath. Actual paths are otherwise equivalent; retain raw mismatch. Malformed protocol JSON differs in parser message and structured causes (Node string in data vs Rust nested cause) and path separator. Missing repo and runtime yield native Node ENOENT vs structured Rust system error with code 2 and actual same path. Permission reverse order, singleton, version 2.0, duplicates, empty, invalid string/type/version/mixed list exact; malformed TOML and missing file are raw Node diagnostic vs structured Rust error differences.

Session: all 15 retained settings byte strings exactly equal, including CRLF insertion/replacement and null effort. Actual list/get positive cases exact, model/provider vendor and reasoning-effort/multimodal array order preserved; max safe integer accepted. Static text/image/volatile model success exact; independently checked group order zeta,alpha and base definition order. Missing prompt and duplicate tools actually rejected. First Session divergence set-unsupported: source data [{model_id:"second",reasoning_effort:"low"}], Rust [{runtime_config_path:...}]; structured validation contract mismatch, not stack delta. Duplicate active ID source data [{runtime_config_path:...,model_id:"first"}], Rust [{model_id:"first"},{runtime_config_path:...}]; also structured contract mismatch. Missing provider, duplicate modality, duplicate tool differ only in JS stack/name/message diagnostics appended to otherwise same error envelope. Unsafe integer source TOML parser refuses lossless representation; target validator refuses unsafe integer with different message and data. Missing prompt real native read ENOENT vs Rust system error 2, cause and data differences. Raw artifacts retain all failures.

## Commands/exits
Workdir D:/homegrowh_harness/.local/worktrees/chat-batch-k019-c001.
- git rev-parse HEAD / git branch --show-current: 0; baseline and branch as above.
- PowerShell Get-FileHash SHA256 for every source_and_knowledge_sha256 entry relative to repository and target_sha256 entry relative to package/chat-workspace/rust: both scans before and after 33/33 + 44/44, exit 0. Manifest SHA256 batch 8459785F550FDDB28C69C808C5CEBF1C6AA914EAA00798374F75E2945B26940C; target A1984F9CC72D2B2BB4DBAA8237FDE26EECE06B224BFAA4FD63D926DC583E4317.
- node independent-k019-c001/worker3-source.mjs: exit 0, 25.
- Copy-Item package/chat-workspace/rust/Cargo.lock independent-k019-c001/worker3-crate/Cargo.lock; cargo run --offline --manifest-path independent-k019-c001/worker3-crate/Cargo.toml -- independent-k019-c001/worker3-inputs.json independent-k019-c001/worker3-rust.json: exit 101, rustc process launch Windows access denied (5) on synstructure; no target result from this attempt.
- cargo run --offline -j 1 --manifest-path independent-k019-c001/worker3-crate/Cargo.toml -- independent-k019-c001/worker3-inputs.json independent-k019-c001/worker3-rust.json: exit 0, 25. Before adding session binary this selected sole binary; explicit --bin k019-worker3-independent for rerun.
- node independent-k019-c001/worker3-compare.mjs: exit 1, strict diff.
- node independent-k019-c001/worker3-session-source.mjs: exit 1, Node strip-only parameter property unsupported; node --experimental-transform-types independent-k019-c001/worker3-session-source.mjs initial exit 1, cbor-x not installed in worktree. Adapter resolved actual installed third-party cbor-x from repository lib/session-runtime-v2/node_modules, no implementation substitution; same command exit 0, 15.
- cargo run --offline -j 1 --manifest-path independent-k019-c001/worker3-crate/Cargo.toml --bin session -- independent-k019-c001/worker3-session-inputs.json independent-k019-c001/worker3-session-rust.json: exit 0, 15.
- node independent-k019-c001/worker3-session-compare.mjs: exit 1, strict diff.
- git diff --exit-code HEAD -- package/desktop_protocol/src/protocol.public.ts plugins/chat-workspace/scripts/chat-local-config.mjs package/chat-workspace/src/backend/permission_catalog.public.ts lib/session-runtime-v2/src/session_api.public.ts: exit 0. Source protocol.public.ts SHA256 27C67DF1D7A140E63D9276274BFA3515DE70062E0DCEA2FF13D7AED6DC738998.

## Artifact hashes
Frozen fixture JSON before respective target source read:
- worker3-fixtures.json 01CE7D30F84F487218EAC8603D14B57B0799274B13F313A1FF38E01F9BB1D1A8
- worker3-session-fixtures.json 25E858E9172574BDF64DA6611A9E319557997314ED3746E55E68EEBD6D5F8A41
- worker3-inputs.json B22B5E113A1A7B1FFF034808943744A957E03DE753627F041A64782DAA819557
- worker3-source.json B4B1B2C93E764C71307736A917A55500C8E47A0D46B6EE77E070827B5B3594C1
- worker3-rust.json 744155536F69DDE7837333989CFFE3DAD1575CC9D5FEA33685862FE44577631B
- worker3-diff.json 1EC7849AF58FF282EEA2FBED6835A745452BE444F549DDCF7267F1CE70294558
- worker3-session-inputs.json 625A56E3CE743A351F7A3AAE80AD5376ADF2126F4591F73AC3E06F34BFFACAA3
- worker3-session-source.json 277E41AA355879F728600FF4E5D4EE9C14BB898D68FF8CEC9372C2DEEAFC3E77
- worker3-session-rust.json 7ED08A5F274558F4C5C38FE577CF9A9459F44225245E96E58E98CDFA46953484
- worker3-session-diff.json 1D35680E8E46D3EC9A1A25E69D486148E72B50EA6DA214B45C29537CD29B059C

## Limitations / NOT_RUN
Registry/cache/catalog, repository port races, storage SQLite, workspace realpath, symlinks, locked file and legacy model NOT_RUN by this worker. No exhaustive malformed dispatch, settings I/O write-failure, fallback registry or static path-removal service integration, production composition, Root admission or real Native evidence. No acceptance beyond exact scoped cases. Node/Rust results compared structurally (array order retained, object order ignored except separate tool group ordering check); settings exact byte equality inferred from identical UTF8 strings for ASCII fixtures. Raw local Node native errors recorded with own properties including stack; no fabricated normalization. Rust Result converted only to equivalent outer value/error object in separate Session harness.
