# @hh/composer-selection-core

Framework-free dependent selection and model search. TypeScript ESM, zero runtime
or peer dependencies. No React/DOM/OpenTUI, provider fetching, persistence, native
execution, permissions enforcement, timers, automatic retries or Session policy.

## Public API

- `validateComposerItems(items, {allowEmptyModels?})`: rejects invalid/duplicate
  IDs, invalid defaults, empty option sets and forward/self dependencies. Models
  must be non-empty unless the caller explicitly allows an uninitialized catalog.
  Context usage is checked, but is never a submitted selection.
- `choicesAt`, `initialSelection`, `selectOption`, `selectedItems`: immutable
  selection operations. Changing a parent resets its direct children by default,
  preserving existing Desktop/TUI behavior. Callers may explicitly request
  `{cascade:'transitive'}` as the fifth argument to reset descendants in definition
  order; unrelated choices remain unchanged. Missing dependent options
  mean the control is hidden, not a fabricated default value.
- `restoreModelSelection`: resolves stable model/reasoning values; returns `null`
  when a late catalog cannot represent them. Caller decides whether/when to retry.
- `searchModels`: accent-insensitive token/subsequence matching on name, ID,
  provider and description; preserves input order, object identity and extra fields.

```ts
import {initialSelection, selectedItems, validateComposerItems} from '@hh/composer-selection-core'
const items = [{id:'mode',label:'Mode',options:[{label:'Fast',value:'fast'}]}]
validateComposerItems(items)
const values = selectedItems(items, initialSelection(items))
```

Inputs/catalog arrays are caller-owned immutable snapshots. Model option caching
uses catalog array identity; replace the array when its contents change. Validate
caller configuration before selection operations. Invalid requested indexes leave
selection unchanged. Dependent dictionaries use own keys, not prototype lookups.

Layout limits (e.g. three permission controls), labels, focus, keyboard handling,
Send eligibility and actual access authorization remain outside this core.
Failures follow the six-field structured error contract, without error flattening.

## Independent lifecycle

```powershell
npm ci
npm run typecheck
npm test
npm pack --pack-destination .test-artifacts
```

All fixtures stay in `.test-artifacts/`. Tests install a real tarball offline with
an empty cache, deny source access, reject private imports, and compile declarations
with ES2022-only NodeNext/Bundler consumers. No application or UI runtime required.
