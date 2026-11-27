# Retired V1 stress launcher

The executable tests/stress/stress.ts was removed: it depended on deleted Session V1 configuration, sandbox registry and native tool execution. No replacement V1 adapter is provided. The campaign/options and mock endpoint helpers/tests remain available for isolated test development; they do not launch a current Session. Existing direct Session V2 tests remain in lib/session-runtime-v2/tests.
