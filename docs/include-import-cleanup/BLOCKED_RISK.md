# Include/import-only gate — deferred risks and reverted experiments

This report distinguishes **direct source-role violations** from **C++ header/implementation pairing**, literal import cycles and **unresolved parser/dependency-model blockers**. The 258 initial blockers are not automatically treated as established architectural violations. No LLVM/C++ call graph or symbol/function inference is in the selected gate.

## Reverted root C++ executable error-header trial

An exploratory root-wide refactor attempted to make the real shared six-field native `src/error.h`/`src/error.cpp` operations into `error.shared_leaf.h`/`error.shared_leaf.cpp`, updating their 15 direct C++ include sites, the error-schema test include and three CMake source references.

The narrow gate showed **13 removed old** `src/** → src/error.h` role edges, but also **11 new** `entry → src/error.shared_leaf.h` edges. Thus even though the raw count decreased by two, the **zero-new-direct-edges rule was violated**, because this profile treats the independent native `main.cpp` files as entry, not the same as a Public API. **All edits were reverted in one patch**: `src/error.h`, `src/error.cpp`, the original include names and original `CMakeLists.txt` source references were restored; neither shared trial file remains. A subsequent gate run confirmed the root `src/**` direct category returned to the exact baseline **36→36**, naming **0→0**. No root executable build, tests or semantic win are claimed for this failed experiment.

Fixing these **entry-to-error** roles requires a real architectural input/contract decision for the executable's entrypoints and error ownership; do **not** just rename every entry to `*.public.cpp` or insert a faux header/alias to make the checker quiet.

## MicroTalk — 6 direct edges and one literal cycle remain

- `src/trainer.worker.mjs → src/engine.mjs`: the worker is a real asynchronous entrypoint. Altering the worker module URL or embedding training orchestration in another source purely for a new role suffix would risk training completion, cancellation and teardown.
- `src/engine.mjs → src/atlas.mjs` and `src/atlas.mjs → src/engine.mjs`: the literal cycle remains after fully restoring the trial. Extracting a new `.shared_leaf.mjs` physically broke it, but introduced a new TS-only source-policy violation; that attempt was not retained. Future work requires a correctly authored TypeScript source/build boundary without changing model checkpoint or on-demand inference behavior.
- `src/index.mjs` has three facade→leaf edges; the attempted physical Public module move reduced them, but newly authored `microtalk.public.mjs` was also rejected by the broad source policy. No role-only rename was accepted.

## Owner reports

- [Filesystems C++](results_cpp_filesystems.md): 18 remaining direct edges are Linux-specific; false implementation pairs for header-only ABI/macros and unresolved third-party CLI11 source provenance are not silently converted into errors in runtime behavior.
- [ChatGPT Web](results_chatgpt_web.md): Source entrypoint identities, browser/cookie/auth/credential lifecycle and provider relay ordering block additional superficial ownership changes. The full package test retains an earlier capability-map fixture mismatch.
- [Tools SDK](results_package_tools.md): Process-runner, terminal state and native tool dispatch remain behavior-sensitive.
- [Message Hub C++](results_cpp_message_hub.md): Treat IPC transport header pairs/Windows and Linux implementation ownership as a cross-platform contract, not six unrelated `#include` typos.

No Linux source was altered; the repository's approximately 1,946 initial dirty/untracked worktree entries were preserved. No checker, test expectation, role classifier, gate baseline, Python/Clang function inference or summary count normalization was changed to improve the score.
