# Image assets and multimodal requests (V1)

The first implemented modality is image; video and audio are reserved for
future work. This contract does not assert that a particular provider/model
supports vision merely because its endpoint uses the Responses protocol.

## Model capability declaration

Each model in configs/settings.toml can declare:

    multimodal = ["image"]

The field is an optional TOML array of unique values: image, video, audio.
Missing means none. The spelling vidio and curly-brace set notation are
invalid TOML/unsupported. Only image has a processing path in V1.

## Sources and asset boundary

The view_image tool accepts two image sources:

- File path, read with view_image({path}) subject to the existing
  filesystem sandbox.
- Public HTTPS URL, read with view_image({url}), subject to the existing
  network sandbox plus DNS/IP and redirect restrictions.

Both sources are read and inspected in RAM. The ordinary tool_result message
contains the complete image snapshot, and the existing database persists it as
a single row. No separate filesystem asset is created. The tool constructs
provider-ready content directly:

    {
      "role": "tool",
      "tool_call_id": "call_123",
      "content": [
        {"type": "input_text", "text": "{\"kind\":\"image_asset\",\"asset_id\":\"sha256:...\",\"sha256\":\"...\",\"mime_type\":\"image/png\",\"size_bytes\":1234}"},
        {"type": "input_image", "image_url": "data:image/png;base64,..."}
      ]
    }

The tool validates image signature, dimensions and bounds and computes the
digest before constructing content. Image bytes appear only once, inside the
input_image data URL. The UI must not render or echo the encoded bytes as text.

## Provider request

The existing history DSL forwards the tool-created content unchanged.
For a Responses endpoint, its function_call_output contains image modality
content without any image-specific Session processing:

    {
      "type": "function_call_output",
      "call_id": "call_123",
      "output": [
        {"type":"input_text", "text":"Loaded image"},
        {"type":"input_image", "image_url":"data:image/png;base64,...", "detail":"auto"}
      ]
    }

The data URL is a provider transport representation of real image bytes.
The asset_id is local and must never be treated as a provider file_id.
This iteration does not implement separate user-upload or Chat Completions
image formatting.

## Scope and limits

- PNG/JPEG/WebP: maximum 10 MiB per asset, validated by signature/dimensions.
- Video and audio: only config vocabulary; no execution or decoding yet.
- No user-upload API or Host CLI image attachment in this iteration.
- No provider file upload, URL proxy, automatic OCR or public image server.
- Failures use the six-field HHError with their original causes preserved.
- Image memory is released after use; persistence is owned by the existing
  tool_result database row rather than a workspace asset lifecycle.

## Model-produced images and next-turn history

The current Chat Workspace image-generation path is distinct from the original
`view_image` tool described above. The selected `model_protocol` JSON DSL
normalizes native provider image outputs into `output_images`; a TypeScript
projector reads the Chat Workspace JSON event selectors, verifies Base64 and
stores the bytes in a private, content-addressed conversation asset. A durable
`chat_workspace/generated_image` event carries metadata, not Base64.

The database projection DSL maps that event to a canonical assistant history
row whose `content` contains an `input_image` with an `hhasset:` reference.
An image-only model response counts as an answer. On the next Request, Session
materializes the asset into a data URL and the endpoint history DSL converts
the assistant image into the selected protocol shape. For a model without image
capability, this projected assistant image is omitted; the original DB record
is unchanged. Complete native Responses output items take precedence and are
replayed without duplicating the model-produced asset.

This history rule does not imply that every endpoint accepts assistant-origin
image input. Provider compatibility still requires a live request test.
