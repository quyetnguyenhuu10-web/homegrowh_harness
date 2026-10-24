# MicroTalk 1M — Homegrowh Harness model extension

MicroTalk is a **real CPU-trained 1,000,019-parameter classifier** plus a
deterministic reply catalog. It is **not a generative LLM** and cannot be
described as understanding most arbitrary daily conversations.

## Architecture

- Model: multinomial logistic regression on hashed Vietnamese character
  2/3/4-grams and word features. 21,276 buckets × 47 intent classes + 47
  bias terms = **1,000,019 float32 trained parameters**.
- Dataset: 47 intent types in `src/intents.json`, producing 1,989 augmented
  training utterances and 47 held-out validation utterances (the last authored
  phrase per intent). Held-out phrases are not reused in training.
- Training: CPU SGD in a separate Node worker thread with real
  cross-entropy loss, per-step accuracy and live progress. The best model
  is checkpointed atomically to `state/weights.bin` (~4 MB) plus metadata.
- Inference: intent classification + authored response selection, simple
  arithmetic, current date/time, uncertain fallback; supports `/v1/responses`
  JSON and SSE response events, *not* tools, reasoning or multimodal input.
- UI: right.panel `microtalk.panel` with live EventSource training telemetry,
  loss chart, restart/stop and test-chat input. Retained panel lifecycle.
- Ownership: Host owns the process; it owns the inference server, worker and
  per-instance panel webserver. Closing panel does not stop serving a model.
- Security: Responses endpoint binds to 127.0.0.1:20139, refuses external
  Origin, **requires native Windows Credential Manager Bearer secret** at
  signature `microtalk/local`. The process stores a random secret using the
  existing Harness credential executable on first panel open. The raw secret
  is not printed, logged or stored in the repository.

## Verified measurements (October 24, 2026)

| Metric | Result |
| --- | --- |
| Trainable parameters | 1,000,019 |
| Train samples including variants | 1,989 |
| Held-out samples | 47 |
| 20 epochs / 39,780 updates | ~2.44 s, 46.81% held-out accuracy |
| 100 epochs / 198,900 updates | ~9.58 s, 46.81% held-out accuracy |
| Final training accuracy | 100% |
| Checkpoint size | 4,000,076 bytes |
| Node unit tests | 7/7 PASS |

**Caveats:** validation is only 47 authored sentences and is not a
representative real-world benchmark. More epochs improved training loss but
did not improve held-out accuracy. Expanding diverse natural conversation
data and evaluating on unseen real messages is the next step; do not inflate
evaluation numbers by including held-out examples in the training set.

## Build and train locally

```powershell
npm --prefix plugins/microtalk run build
npm --prefix plugins/microtalk test
node plugins/microtalk/scripts/train-once.mjs
```

The last command trains a fresh 20-epoch checkpoint without starting the
desktop app; the worker inside the installed extension uses the same engine.
There is no Python or PyTorch dependency. The PyTorch dependency download
was blocked by sandbox DNS, so a dependency-free JS backend was used.

## Host registration and installation

The extension is dynamically declared in `plugins/microtalk/extension.toml`:
`id=microtalk`, `logic=process`, `view=right.panel`,
`capability=models.register`, `model_prefixes=["microtalk/"]`.

1. Build/publish it via Host **ExtensionDeploy(microtalk, install=false)**.
2. **Restart the Host** to reserve the new `microtalk/` model namespace.
   The current session failed to install hot with
   `models_register: Extension has no authorized model namespace`. Do not
   bypass the Host model registry.
3. Approve **ExtensionDeploy(microtalk, install=true)** or install through
   the Host extension catalog, and open **ExtensionOpen(microtalk)**.
4. Opening the panel activates the local inference server and creates a
   native credential; if no checkpoint exists it trains automatically.
   Click **Train / Train lại** for real-time metric streaming when needed.
5. Select `MicroTalk 1M · Vietnamese (experimental)`
   (`model_id=microtalk/vi-1m`) in Chat Workspace.

The local Responses endpoint is
`http://127.0.0.1:20139/v1/responses`. **Unauthenticated curl calls
correctly return HTTP 401**; the Host's Session V2 resolves
`microtalk/local` automatically once credentials exist. The event framing
has unit tests, but full HTTP integration has **not** been verified: the
tool sandbox denies localhost TCP (`connect EACCES`) and Windows Credential
Manager access (`CredReadW: Access is denied`). These are permissions of the
test sandbox; no privileged escape is attempted.

The generated checkpoint is local-only under `state/` and ignored by Git.
Other tracked worktree changes are not modified by this extension.

## New knowledge fine-tuning experiment: Astral Atlas (October 24, 2026)

Run `npm --prefix plugins/microtalk run train:atlas`. This **copies** the existing
1,000,019-parameter conversational checkpoint and fine-tunes the copy in
`state/atlas-weights.bin`. It does **not** overwrite `state/weights.bin`.

The invented task is associating **20 fictional planets** with **20 fictional
guardian creatures**. No external/world knowledge can supply these facts. The
`src/atlas-dataset.json` mapping is training supervision; at inference time
`src/atlas.mjs` does **not** look up planet-name strings. Instead, it classifies
the question using trained weights and decodes the predicted class into a
displayable planet-and-guardian answer.

The experiment uses *three separate question-template sets*: 640 train
questions (8 phrasings × 4 variants × 20), 20 development questions to select
the checkpoint, and **60 held-out test questions** (3 completely different
phrasings × 20). The held-out set is only evaluated after training for the
before/after comparison. Checkpoint selection uses dev, not test.

Observed on CPU (45 epochs, ~1.39 s):

| Metric | Value |
| --- | --- |
| Held-out accuracy before fine-tuning | **2/60 (3.33%)** |
| Held-out accuracy after fine-tuning | **60/60 (100%)** |
| Development accuracy | **20/20 (100%)** |
| Number of original weights changed | **68,103** |
| Trained model parameter count | **1,000,019** |
| New training sentences | 640 |
| Independent held-out test sentences | 60 |

The model can then answer through `respond()` or its local Responses API:

- “Đi du lịch đến hành tinh Fenzai thì gặp linh thú nào?” → Fenzai,
  **Phượng hoàng băng**.
- “Vị thần hộ vệ của hành tinh Baseno là con gì?” → Baseno, **Cá voi sấm**.
- “Trên hành tinh Vorixa, sinh vật linh thiêng được gọi là gì?” →
  Vorixa, **Kỳ lân lục bảo**.
- “Hành tinh Chualu có linh thú nào?” → model abstained in the checked probe.

**Interpretation:** this is strong evidence of learning *previously unseen
arbitrary associations* and transferring them to different wording **for the
same 20 entities**. It does **not** demonstrate open-world understanding,
general factual reasoning, or reliable out-of-distribution rejection.
Because all 20 names appear in the training set, 100% must not be
misrepresented as generalization to unknown planets. The supplementary
knowledge model is a task-specific fine-tuned copy, not a single merged
continual-learning network. Training and report JSON remain local in
`state/atlas-report.json`.

