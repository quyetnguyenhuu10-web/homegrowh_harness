# Agent hot extension — real Electron recording

The demo records the actual production Electron Host + Chat Workspace while
running native Session V2, native file tools, real Host deployment permission,
live extension installation and panel activation. **Only the model provider is
scripted**. The mock server returns deterministic OpenAI Responses SSE frames.
This is not a demonstration of autonomous source-code reasoning.

## Completed capture

- Video: out/2026-10-24T16-33-38-350Z/agent-creates-extension.mp4
- H.264 MP4, 1280 × 800, 15 FPS, 26.47 seconds, 397 frames.
- Evidence in the same dated folder: timeline.json, desktop.log, provider.log,
  and recorder.log.
- Scenario: actual composer Send → LoadTool → native write (8 new source files)
  → ExtensionList → Host deploy approval popup → ExtensionDeploy install=true
  → Desktop extension button → working Agent Spark panel.
- Generated plugin source: ../../plugins/agent-demo-spark/

The successful run used an isolated Host profile and SQLite database under the
dated output directory. Its own private runtime settings select a local mock
model and dummy local credential. The launcher does not edit canonical
configs/settings.toml or existing conversations.

## Reproduction

From the repository root, use:

    node scripts/demo-hot-extension/run.mjs

The demo requires that plugins/agent-demo-spark does not already exist. Its
launcher intentionally refuses to overwrite a plugin. To repeat, explicitly
archive the generated source and then manually remove only that demo plugin
after inspecting its files. Never delete unrelated plugins or your actual Host
profile. Option --no-build skips rebuilding production UI/Host; option
--no-record exercises the same native path without capturing video.

Portable ffmpeg is installed locally in the demo folder's
node_modules/@ffmpeg-installer/win32-x64/ subtree. The recorder consumes
Chrome DevTools frames captured from the real Electron renderer and encodes
them as H.264. There is no replacement HTML, reenactment, or fake popup.

## Interpreting the video

The provider chooses tool calls in advance, but tool results are real and
correlated. The native write tool creates the plugin's files, the Host
actually validates/builds/publishes/installs it, and the deployment approval
comes from a scripted click on the real on-screen consent button.
No privileged approval is sent in the provider payload. The result
demonstrates the working native extension pipeline, not AI coding ability.
