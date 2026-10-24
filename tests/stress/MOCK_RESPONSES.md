# Local Responses mock — continuous tools + mixed SSE streams

Standalone, offline, OpenAI Responses-compatible mock provider. It needs
no real AI service. The existing default model remains unchanged. A new
model picker entry, **Mock SSE Tool Loop (local)**, points to this server.

## Start and use

From D:\\homegrowh_harness, start the service:

    node tests/stress/mock_responses_provider.mjs

Endpoint: http://127.0.0.1:18081/v1/responses

Health and counters: http://127.0.0.1:18081/health

In Desktop select **Mock SSE Tool Loop (local)** and send any prompt.
Use **Cancel** in Desktop to stop the infinite tool loop. Stop the local
mock server with Ctrl+C. The service is NOT auto-started by Desktop.

The model shares the local fixture credential ID hh-stress/local with the
existing mock stress model. If Credential Manager requests a credential,
provide any nonempty dummy local value. The mock endpoint ignores auth;
do not enter a real credential.

## Settings

Default is unlimited tool calls (max-tools=0) until Cancel. For a
bounded 50-tool run with larger, slower streams:

    node tests/stress/mock_responses_provider.mjs --max-tools=50 --delay-ms=4 --long-chars=10000 --chunk-chars=28

Every request examines incoming function_call_output entries and chooses
the next call ID deterministically from the last completed mock call. This
does not share a global turn cursor between conversations.

Responses alternate short (~75 characters) and long (~6200 characters)
commentary streamed through SSE deltas, then emit a function_call item
and response.completed containing the complete native output items.
With max-tools=N, the next request emits a final answer.

The first request may call LoadTool(standard) to activate tool definitions.
Afterwards the sequence cycles available read, glob, grep, harmless Shell
echo, todowrite and TerminalList tools. The provider never selects edit_file.
It also avoids modifying user files, spawning uncontrolled processes,
or making external web calls by default.

Optional: --allow-write includes the write tool with paths limited to
unique .hh_mock_stress_probe_NNNNNN.txt files in the Session workspace;
there are still zero edit_file calls.

## Verify endpoint protocol

    node --test tests/stress/mock_responses_provider.test.mjs

Tests check real HTTP/SSE frames, alternating sizes, history-driven tool
sequence, bounded final answer, and exclusion of edit_file.
Native Session V2 and actual tool execution are intentionally not launched
by the endpoint test. Selecting the mock model in Desktop exercises the full
Session/Message Hub/tool runtime path.
