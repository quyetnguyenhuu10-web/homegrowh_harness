import { mock } from "bun:test"
import { createRequire } from "node:module"

// The legacy source tests span two package roots. Alias the SDK's React peer
// modules to the consumer's actual exports (no fake hooks/renderers), matching
// the single React instance used when the compiled SDK is installed there.
const consumer = createRequire(new URL("../package.json", import.meta.url))
const sdk = createRequire(new URL("../../../package/chat-ui-react/package.json", import.meta.url))
const composition = createRequire(new URL("../../../package/chat-workspace/package.json", import.meta.url))
for (const name of ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/server", "react-dom/client"]) {
  for (const owner of [sdk, composition]) {
  const target = owner.resolve(name)
  if (target !== consumer.resolve(name)) {
    const actual = consumer(name)
    mock.module(target, () => ({ ...actual, default: actual }))
  }
  }
}
