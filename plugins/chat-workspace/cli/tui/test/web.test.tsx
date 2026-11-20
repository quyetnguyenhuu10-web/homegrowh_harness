/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { web } from "../src/tools/web/index.js"

// Headless regression: never bind the test runner's real stdin.
test("web fixture renders and releases its owned renderer", async () => {
  const ui = await testRender(
    () => (
      <scrollbox
        width="100%"
        height="100%"
        scrollX={false}
        scrollY={true}
        focusable={true}
        horizontalScrollbarOptions={{ visible: false }}
        contentOptions={{ flexDirection: "column" }}
      >
        {web(
          "search",
          "OpenTUI terminal UI",
          true,
          {
            action: "search",
            query: "OpenTUI terminal UI",
            engine: "auto",
            engines: ["duckduckgo", "bing"],
            results: [
              {
                title: "OpenTUI",
                url: "https://opentui.com/",
                snippet: "A TypeScript library for building terminal user interfaces.",
                engine: "duckduckgo",
              },
              {
                title: "anomalyco/opentui",
                url: "https://github.com/anomalyco/opentui",
                snippet: "The OpenTUI repository, examples, documentation, and source code.",
                engine: "bing",
              },
              {
                title: "OpenTUI documentation",
                url: "https://opentui.com/docs",
                snippet: "Documentation and API reference for OpenTUI.",
                engine: "duckduckgo",
              },
              {
                title: "OpenTUI examples",
                url: "https://github.com/anomalyco/opentui/tree/main/examples",
                snippet: "Example terminal applications built with OpenTUI.",
                engine: "bing",
              },
              {
                title: "OpenTUI Solid",
                url: "https://github.com/anomalyco/opentui/tree/main/packages/solid",
                snippet: "SolidJS bindings for OpenTUI.",
                engine: "duckduckgo",
              },
              {
                title: "OpenTUI Core",
                url: "https://github.com/anomalyco/opentui/tree/main/packages/core",
                snippet: "Core renderer primitives and terminal UI building blocks for OpenTUI.",
                engine: "bing",
              },
            ],
          },
          "",
        )}

        {web(
          "fetch",
          "https://opentui.com/",
          true,
          {
            action: "fetch",
            url: "https://opentui.com/",
            finalUrl: "https://opentui.com/docs/",
            title: "OpenTUI Documentation",
            mime: "text/html",
            bytes: 24_832,
            format: "markdown",
            content: [
              "# OpenTUI",
              "",
              "Build rich terminal interfaces with TypeScript.",
              "",
              "OpenTUI provides layout, text, scrolling, mouse input, hyperlinks, and composable renderables for terminal applications.",
              "",
              "## Getting started",
              "",
              "Install the core package and choose the renderer integration that matches your application.",
              "",
              "## Layout",
              "",
              "Compose interfaces with boxes, text, flex layouts, padding, borders, and nested renderables.",
              "",
              "## Input",
              "",
              "Handle keyboard, mouse, scrolling, and focus directly inside terminal components.",
              "",
              "## Rendering",
              "",
              "The renderer keeps terminal updates efficient while preserving interactive state between frames.",
              "",
              "## Links",
              "",
              "Hyperlinks can be emitted through terminal-supported link sequences and remain clickable in compatible terminals.",
              "",
              "## Scrolling",
              "",
              "Long content can live inside scroll containers with independent vertical and horizontal movement.",
              "",
              "## Solid integration",
              "",
              "The Solid renderer maps reactive state into OpenTUI renderables without requiring a browser DOM.",
              "",
              "## Examples",
              "",
              "Example applications demonstrate lists, dialogs, editors, dashboards, and custom terminal controls.",
            ].join("\n"),
            links: [
              { text: "GitHub", url: "https://github.com/anomalyco/opentui" },
              { text: "Examples", url: "https://opentui.com/docs/examples" },
            ],
          },
          "",
        )}

        {web(
          "fetch",
          "https://example.invalid/",
          false,
          null,
          "Request timed out",
        )}
      </scrollbox>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Request timed out")
  } finally {
    ui.renderer.destroy()
  }
})
