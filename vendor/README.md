# Vendor research checkouts

Local shallow checkouts for the Codex cross-session cache investigation. These repositories are research inputs, not build/runtime dependencies of Homegrowh Harness. No upstream dependencies were installed and no upstream builds were run.

| Directory | Origin | Inspected commit |
|---|---|---|
| codex | https://github.com/openai/codex.git | 67f0994b532b8740f14b5b738af7b7b2a915b1d6 |
| pi-mono | https://github.com/badlogic/pi-mono.git | 83740ffa7a91d294cbc08569699ab6718631629a |

Research report: `../docs/research/codex-cross-session-cache-deep-dive.md`.

These are nested Git repositories. Do not accidentally `git add` their complete trees or turn them into submodules. This investigation did not change the root `.gitignore` or commit any files. Each checkout retains its own upstream license.
