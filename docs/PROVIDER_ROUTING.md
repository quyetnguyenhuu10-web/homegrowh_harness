# Explicit provider and protocol selection (Session V2)

The model catalog owns `credential_id` and `active_endpoint`. Credentials are
resolved by `secrets::resolve_secure` inside Session V2, never from a provider
definition. URL hostnames and path suffixes do **not** select the request protocol.

## Static models

- `configs/settings.toml`: each `[[model]]` declares `model_id`,
  `provider_id`, `protocol_id`, `credential_id` and `active_endpoint`.
- `configs/providers.toml`: each `[[provider]]` declares `id` and `transport`.
  Only `http_sse` is implemented currently.
- `configs/model_protocol.json`: `protocols[protocol_id]` owns the request,
  history, usage, reasoning and stream mapping. The legacy `routes` array is
  retained for unrelated canonical-history conversion callers, **not** for
  Session V2 request routing.

The static model mapper finds the model by ID, validates its declared provider
against `providers.toml`, resolves the protocol by ID, and snapshots
`provider_id`, `protocol_id`, `transport_id`, the model's URL and credential
signature into the native session configuration.

## Extension models

Extensions own their model catalog in RAM and publish `provider_id`,
`protocol_id`, and `transport_id` with each model. An extension's
`provider_id` must equal its registered extension ID; the Host validates the
protocol ID and transport before accepting the model. No extension adds a
static entry to `settings.toml` or `providers.toml`, and the Host has no
provider-specific switch.

For Codex Gateway and ChatGPT Web, the Host still attaches trusted
`hh_conversation_id` query metadata to their localhost endpoint before the
request. This is conversation scoping, not protocol selection.

## Existing installations

The canonical installed `settings.toml` is not overwritten during build.
When Desktop starts using its **auto-selected installed runtime**, it adds
missing provider/protocol IDs for known shipped model IDs, without changing
other model fields. The first migration preserves an exact backup at
`settings.toml.before-provider-routing.bak` and atomically replaces the text.
Unknown custom models without IDs fail closed and require explicit declarations.
Custom `--runtime-config` paths are never modified automatically.

The provider registry is seeded only if absent, respecting existing installed
provider definitions.
