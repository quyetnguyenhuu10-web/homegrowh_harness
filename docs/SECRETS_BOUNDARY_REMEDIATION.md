# Secrets validation, error and wipe boundary continuation

## Scope and contracts

Fresh baseline: `.verify-audit/source-sandbox-next-before.json`, **1,612** whole
repository / **50** `lib/secrets` diagnostics. Final:
`.verify-audit/source-secrets-final.json`, **1,577 / 15**. The name of the baseline
file reflects the initial owner survey; the retained code changes are confined
to `lib/secrets` and this documentation.

Public API signatures, Error/Result representations, credential persistence
constants, UTF-8 conversion, native credential calls, backend size-limit checks,
secret-buffer allocation and erasure algorithms are unchanged. No permission,
retry, fallback or deployment policy is added. The original public umbrella,
Linux-specific source, existing tests and checker files are unchanged.

## Dependency and ownership changes

- `credential.public.cpp` explicitly validates Windows inputs before dispatching
  to the credential storage leaf. Validation is now an independent
  `validation.h`/`validation.cpp` pair, not an implementation header consumed by
  another leaf. The native backend still captures OS failures immediately.
- Signature/value validation order, cause order, operation names and fail-fast
  branches are preserved. `resolve_secure_session` explicitly retains the former
  `get_session` identity if validation throws, rather than changing it to the
  outer resolver operation. Backend errors are forwarded without a new wrapper.
- `error.shared_leaf.h` contains the unchanged error construction and exception
  mapping primitive. Native/memory leaves must retain native facts or capture
  an exception where it occurs; a later Public operation cannot reconstruct
  those facts. Merging unrelated leaves or copying the envelope logic is not an
  appropriate alternative. The primitive invokes a supplied local callable once
  only to map its exception; it contains no retry, recovery or credential policy.
- `wipe.shared_leaf.h/.cpp` owns the unchanged `secure_zero`, `wipe_string` and
  `StringWiper` primitive. Destructors and backend temporary buffers need erasure
  at their actual last-use boundary; Public sequencing cannot wipe them earlier.
  Merging credential storage with secure-buffer ownership or private copies would
  couple independent operations or duplicate erasure semantics. It depends only
  on the standard library and host OS, not on the error primitive or other leaves.
- SecureString allocation, move, destructor and source-wiping bodies remain in
  their existing unit unchanged. Removing the zeroing primitive from that unit
  breaks the old `wipe`/`secure_string` dependency cycle without changing buffer
  lifetime. Existing resolver/get/factory composition is not redesigned here;
  this is not a claim that every operation-level architecture rule is proven.
- Legacy `error.h` and `wipe.h` now only include their corresponding shared
  primitive so existing Linux includes remain valid. Their strict source debt
  is retained, not suppressed. `credential.h` is also retained unchanged: an
  initial removal was caught by compilation of the unchanged Linux backend test
  and reverted before final verification.
- CMake links the independent compiled validation/wipe units into the library
  and existing fake-Linux test target. A new test-owned fake Windows backend
  links the production Public dispatcher without accessing the credential store.

Both Shared Leaf units record their reasons/alternatives in source. Error, wipe,
SecureString and validation runtime bodies were compared as C++ tokens with
string literals preserved, ignoring only formatting/comments. Original Linux
source, original test files and recorded checker SHA-256 hashes match the baseline.

## Measured source result

| Category in secrets | Before | After |
| --- | ---: | ---: |
| Direct role-boundary reports | 44 | 11 |
| Dependency cycles | 1 | 0 |
| Header/implementation-pair reports | 4 | 3 |
| Unresolved source references | 1 | 1 |
| **Total** | **50** | **15** |

Net decrease: **35**; diagnostics outside `lib/secrets` match exactly. Some
remaining Linux validation references relocate from the former inline header
implementation to its compiled unit; those dependencies are not claimed fixed.
The final 15 consist of 11 Linux role-boundary reports, three legacy header-pair
reports, and one unresolved Windows SDK `wincred.h` identity in the source-only
analyzer. Native compilation finds that SDK header; its diagnostic is retained
for separate analyzer review. Strict source gate remains **FAIL** with 1,577
repository diagnostics.

## Verification

- New `secrets_public_boundary` test was compiled/run before implementation and
  **FAILed** because invalid input reached the fake backend. After the refactor
  it **PASSes**. It covers validation-before-storage, binary values, error-only
  Results, independent causes/order, backend routing, unchanged lower error
  trees, system/unknown exception envelopes, zeroing and move-only buffer ownership.
- MSVC Debug library, new Public regression, native credential test and existing
  fake-Linux test target all compile in the checkout-local isolated build tree.
- Targeted CTest: **15 PASS / 1 FAIL**. The new Public test and all **14** existing
  fake-Linux backend scenarios pass on Windows. This is not native Linux testing.
- Native `secrets_credential` fails at `CredWriteW` with code 5 and `persist=2`.
  Linking the same credential test object separately with the pre-existing
  `build/lib/secrets/Debug/secrets.lib` reproduces the same API/code/persistence
  failure. This is an existing-binary A/B check, not a fresh pre-edit source
  rebuild or proof of the ultimate OS/PSEC cause. Real credential-store success
  remains unverified in this Session; no out-of-sandbox retry was attempted.
- The standalone production credential executable was not built/deployed, so its
  post-build copy cannot replace a caller-owned helper. The separate CLI protocol
  suite was not run against stale artifacts.
- Root `verify:quick`: **17/17 PASS**. Source checker selfcheck: **55 PASS**.
  New/rewritten primitive/validation/test files pass scoped clang-format, and
  scoped `git diff --check` passes. No TS/Session/Host/plugin or wire changes were
  made; the separate semantic profile was not run.

Evidence: `.verify-audit/secrets-{red-build,red-test,green-build,green-ctest}.log`,
`.verify-audit/secrets-baseline-{link,test}.log`,
`.verify-audit/check-secrets-preservation.mjs` and the source snapshots above.
