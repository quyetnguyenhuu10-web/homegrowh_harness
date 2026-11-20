import assert from "node:assert/strict";
import { webFetchModelText, webSearchModelText } from "../src/web/model_text.js";
import { executeTodowriteToolCall } from "../src/todowrite/logic.js";
import { webfetchImageResult } from "../src/_runtime/tool_host_operation.webfetch.support_public.js";

const search = {
  query: "native MCP protocol", engine: "auto" as const,
  engines: ["bing" as const],
  results: [
    { title: "MCP spec", url: "https://example.org/spec", snippet: "Tool transport", engine: "bing" as const },
    { title: "Bridge notes", url: "https://example.org/bridge", snippet: "", engine: "bing" as const },
  ],
};
const searched = webSearchModelText(search);
assert.match(searched, /MCP spec/);
assert.match(searched, /https:\/\/example.org\/spec/);
assert.match(searched, /Tool transport/);
assert.ok(searched.indexOf("MCP spec") < searched.indexOf("Bridge notes"));
assert.doesNotMatch(searched, /"engines"|"engine"|"results"/);

const fetched = webFetchModelText({
  url: "https://example.org/start", finalUrl: "https://example.org/final",
  title: "Fetched Page", mime: "text/html", bytes: 98765, format: "markdown",
  content: "# Hello\n\nContent with <details>.",
  links: [{ text: "Next", url: "https://example.org/next" }],
});
assert.match(fetched, /Requested URL: https:\/\/example.org\/start/);
assert.match(fetched, /URL: https:\/\/example.org\/final/);
assert.match(fetched, /Title: Fetched Page/);
assert.match(fetched, /# Hello\n\nContent/);
assert.match(fetched, /Next: https:\/\/example.org\/next/);
assert.doesNotMatch(fetched, /"bytes"|98765|"mime"|"format"/);

const todo = await executeTodowriteToolCall({
  id: "todo-test", type: "function", function: {
    name: "todowrite", arguments: { todos: [
      { content: "Check model text", status: "in_progress", priority: "high" },
      { content: "Run regression", status: "pending", priority: "medium" },
    ] },
  },
}, { repositoryPath: process.cwd() });
const data = JSON.parse(todo.content as string);
assert.match(data.modelText, /1\. \[in_progress\] \[high\] Check model text/);
assert.match(data.modelText, /2\. \[pending\] \[medium\] Run regression/);
assert.deepEqual(data.metadata.todos[0].content, "Check model text");

// Legacy webfetch must expose an actual vision part, not only a success string.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const image = webfetchImageResult("web-image", "https://example.org/plot.png", "image/png", png);
assert.equal(image.tool_call_id, "web-image");
assert.ok(Array.isArray(image.content));
if (!Array.isArray(image.content)) throw new Error("webfetch image lost its media parts");
assert.equal(image.content[0]?.type, "input_text");
assert.equal(image.content[1]?.type, "input_image");
if (image.content[0]?.type !== "input_text" || image.content[1]?.type !== "input_image")
  throw new Error("webfetch image part kinds are wrong");
assert.deepEqual(JSON.parse(image.content[0].text), {
  url: "https://example.org/plot.png", mime_type: "image/png", width: 1, height: 1,
});
assert.equal(image.content[1].image_url, `data:image/png;base64,${png.toString("base64")}`);
assert.ok(!image.content[0].text.includes(png.toString("base64")));
assert.throws(() => webfetchImageResult("bad", "https://example.org/plot.png", "image/png",
  Buffer.from("invalid image")));
