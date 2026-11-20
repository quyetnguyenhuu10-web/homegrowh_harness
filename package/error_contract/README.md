# Canonical process-neutral error contract

`src/error.public.ts` is the sole authored runtime and public type definition.
It has no Host, Session, Plugin, UI or platform dependencies.

Run `npm run build` to typecheck in strict mode and emit `dist/error.public.js`
and its declaration. Build also regenerates the legacy relative entry's
`error.d.mts` from that same declaration; do not edit it separately.
`prepare` and `prepack` build artifacts before installation/packaging.

New consumers import `@hh/error-contract`. The legacy `error.mjs` facade
remains available to existing relative imports. Both entries return the exact
same function objects and retain the six-field envelope and pass-through
identity of an existing valid HHError. No runtime implementation is cloned.

Run `npm test` for identity, descriptor safety, cycles and native-cause tests.
