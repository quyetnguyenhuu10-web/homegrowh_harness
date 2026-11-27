# Retired V1 launcher

Removed tests/session_runtime_cli.ts, config.ts and config.test.ts, plus the two lifecycle tests that spawned/stubbed the retired V1 entry. The reusable activity, approval, driver and stream-lifecycle tests remain. The old flat register config and native tool approval are not compatible with current V2 config/tool_executor ownership; no V1 adapter was created. Current V2 direct API tests live in lib/session-runtime-v2/tests.
