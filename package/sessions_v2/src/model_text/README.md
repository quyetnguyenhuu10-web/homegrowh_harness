# Session V2: model-facing tool text

This directory owns the **model-facing copy** of native and MCP tool results.
The Session keeps the original structured JSON and image parts in tool events,
UI responses, and DB history. There is no second tool execution or mutation of
the original result.

- `model_text.public.cpp` dispatches by the original tool name.
- **Each registered native tool has its own `<tool>.cpp` file.** A tool with a
  purpose-built `modelText` uses it verbatim; a tool without it builds text
  from its actual result. These files can be independently tailored without
  changing the public Execute envelope.
- `format.shared_leaf.cpp` is the deterministic primitive for existing
  `modelText`, plain textual output, mixed result batches, and six-field
  HHError causes. No tool executes or reads Session state here.
- `mcp.cpp` renders dynamic MCP aliases as `<mcp_result>` XML. **Every field**,
  including scalars (`ok`, `isError`, metadata), objects, empty containers,
  and array items, has its opening tag, value, and closing tag on separate
  lines. A standard MCP `content` text part is unwrapped into `<content>`;
  multiple parts receive independently delimited indexed `<item>` elements.
  Embedded newlines are kept inside
  their field, and XML delimiters in file contents are escaped so they cannot
  impersonate closing tags. Only the outer tool-result JSON is decoded:
  JSON-shaped strings in `content[].text` remain literal text, not extra
  parsed fields. Invalid XML field names use `<field name="...">`.
  Imported `mcp_` results in restored history use the same renderer before
  the existing tool-result DSL; the original DB/UI JSON remains unchanged.
- Real `input_image` parts **bypass text-only formatting**. Session still
  projects adjacent text metadata separately and forwards the images as native
  provider parts. Image payloads are never serialized into `modelText`.

The `Execute` owner combines the per-child text in input order, separated by
`[child-id] tool-name` headers, into one authoritative `modelText`. The
generic model protocol uses that string without attempting a second rendering
of the structured child records. If a historical batch has no `modelText`,
the legacy structural projection remains supported for replay.
