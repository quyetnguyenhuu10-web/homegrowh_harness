# Codex Windows sandbox comparison

Reviewed 12 October 2026 against OpenAI documentation and source. Current Codex
supports native MXC and legacy elevated/unelevated implementations. The former
uses process security environments; the latter use account/token/ACL machinery.

| Upstream responsibility | Homegrowh responsibility |
| --- | --- |
| windows-sandbox-rs setup_provisioning/sandbox_users.rs | windows/provisioning: explicit group/member setup, caller-owned account credentials |
| windows-sandbox-rs acl.rs | windows/access: RX/W/DELETE grants without FILE_DELETE_CHILD, explicit carveouts |
| windows-sandbox-rs cap.rs | windows/capability: optional explicit SID persistence |
| windows-sandbox-rs token.rs | windows/token: legacy flags and SID composition, diagnostic only |
| windows-sandbox-rs elevated/runner_client.rs | run.cpp and worker.cpp: separate-account trusted bootstrap |
| mxc-sandbox native.rs and Microsoft secenv.rs | windows/policy and windows/process/native_launch.cpp: PSEC environment and process attributes |
| Microsoft ProcessSecurityEnvironment.fbs | windows/policy/specification.cpp: PSEC 1.0 filesystem-only encoding |

The legacy restricting SID set contains capability, account, logon and Everyone
SIDs. An account/Everyone allow ACE on an outside object can satisfy that write
restriction. Omitting FILE_DELETE_CHILD protects denied children, but does not
provide a universal outside-workspace boundary.

Production Homegrowh uses native PSEC for child filesystem policy. It returns
native failures instead of silently selecting a legacy token. The supplied
account remains non-admin; workspace ACLs still provide ordinary account access. Native account logon loads its Windows profile, which the fresh-account PSEC test required. The trusted parent prepares/pins roots before switching accounts; the runner does not reopen private ancestor directories.
Outside read grants are explicit inputs.

Tests exposed a pre-existing hardlink alias bypass: writing an inside name could
modify the outside name of the same file. The current V2 intentionally does
not recursively preflight existing workspace hardlinks/reparse points. Native
PSEC still rejects creation of outside hardlinks/junctions, but **does not
protect against a pre-existing hardlink alias**. Explicit security path
components are still validated; this is not a full filesystem isolation
guarantee for a workspace containing existing aliases.

Homegrowh does not port account/password installation, firewall/network policy,
learning mode or the full MXC SDK. It does not forcibly terminate processes,
including on timeout/cleanup. Token and SBOX probe executables are research
fixtures rather than production backends or security acceptance tests.

Sources:

- [OpenAI Windows sandbox](https://learn.chatgpt.com/docs/windows/windows-sandbox)
- [Codex token implementation](https://github.com/openai/codex/blob/main/codex-rs/windows-sandbox-rs/src/token.rs)
- [Codex ACL implementation](https://github.com/openai/codex/blob/main/codex-rs/windows-sandbox-rs/src/acl.rs)
- [Codex native MXC launch](https://github.com/openai/codex/blob/main/codex-rs/mxc-sandbox/src/native.rs)
- [Microsoft PSEC schema at Codex's pinned dependency revision](https://github.com/microsoft/mxc/blob/6cd3d58f05d3447e67109cfb75e042803b843ca4/external/windows-sdk/ProcessSecurityEnvironment.fbs)
- [Microsoft PSEC ownership/API at that revision](https://github.com/microsoft/mxc/blob/6cd3d58f05d3447e67109cfb75e042803b843ca4/src/backends/learning_mode/windows/src/secenv.rs)
- [CreateProcessSecurityEnvironment API](https://learn.microsoft.com/en-us/windows/win32/api/processmodel/nf-processmodel-createprocesssecurityenvironment)
