# Shared Host Renderer

Canonical source for the Host shell, layout, navigation, application rail,
Right Panel, extensions, overview, presentation state and CSS.

- `src/renderer_bootstrap.public.ts`: composes the renderer once with an
  injected internal transport; returns the existing scoped guest-facing APIs.
- `src/renderer_transport.contract.ts`: transport contract for the host adapter.
- `src/`: DOM owners, state and presentation modules.
- `applications/`: independent Home, MCP and Personalization documents.

Electron's `host/desktop/src/desktop_preload.public.ts` injects IPC and
exposes only the existing scoped APIs through contextBridge. The renderer
does not import Electron or Desktop implementation modules. The desktop build
still emits the same main/preload and application artifact locations.

This is the source organization step, not a Web implementation. Existing
transport operation names, native surface geometry and guest lifecycle semantics
are intentionally unchanged. A future browser adapter must supply authenticated
HTTP/SSE operations and browser-specific embedding; it must not expose arbitrary
IPC channels to network clients. Workspace Frontend remains independent.

Fresh-checkout dependency installation includes this package through
`scripts/bootstrap-dependencies.mjs`.
