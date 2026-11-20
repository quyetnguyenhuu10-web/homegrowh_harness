# Provider image outputs — JSON DSL

`configs/model_protocol.json` selects `output_images` by registry-relative
file path. The file maps **protocol route IDs** to reusable `rule_sets`.
`sessions_v2/executable/runtime/config_parser.cpp` resolves the same route as
the request/history/usage DSL and includes the selected rule set in
`request_protocol.output_image_rules`. Routes without a mapping produce no
image output event.

The generic `model_protocol::output_images` interpreter accepts `cases`:

- `event`: `{path:[...],equals:...}` selects the provider packet.
- `items`: `{path:[...],array:true|false}` selects an item or an item array.
- `item_when`: `{path:[...],equals:...}` selects each output item.
- `exclude` (optional): ordered `{path,equals}` filters (any match excludes).
- `payload`: path to nonempty encoded image data.
- `identity` (optional): path to the provider item ID for deduplication.
- `encoding`: currently `base64` only.

Keys, event names and paths have **no hardcoded provider identifiers** in the
interpreter. A matched malformed output fails with a structured protocol error;
unmatched packets are ignored. Configuration is validated during Session
registration (before calling the provider).

For each matching packet, Session V2 publishes `provider/output_images` with
`data: {phase: "request", images: [{id?,encoding:"base64",data:"..."}]}`.
Chat Workspace never parses provider SSE names. It validates image bytes,
stores them as private content-addressed assets, and appends a
`chat_workspace/generated_image` metadata event for history and UI. Duplicate
IDs from an item completion followed by a response completion are suppressed
once per Send. `provider/output_images` is transient and excluded from DB
journals; provider-native response output and reasoning replay are unchanged.

Generated image payloads currently travel through the existing provider event
transport. Its size ceiling still applies until image bytes have a dedicated
binary channel. Enabling provider built-in image generation is a separate
request-tool-selection concern, not part of this result DSL.
