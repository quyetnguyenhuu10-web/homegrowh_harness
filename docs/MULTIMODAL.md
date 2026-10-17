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
