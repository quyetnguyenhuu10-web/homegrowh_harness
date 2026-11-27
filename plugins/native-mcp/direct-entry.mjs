// Native MCP standalone HTTP process.
import { randomUUID } from "node:crypto";
import { startHttp, stderrConsole } from "./dist/standalone-http.mjs";
stderrConsole();
const { openApplicationPanel, closeApplicationPanel, stopApplication } = await import("./dist/plugin.mjs");
const pages = new Set();
await startHttp({title:"Native MCP",version:"0.2.1",description:"Bật/tắt Native MCP và quản lý repository; giữ nguyên quyền sandbox hiện có.",iconFile:new URL("./icon.svg",import.meta.url),
  async open(context) {
    const instanceId = randomUUID();
    const repositoryPath = context.repositoryPath;
    if (repositoryPath !== undefined && repositoryPath !== null && typeof repositoryPath !== "string") throw TypeError("Invalid repositoryPath");
    const result = await openApplicationPanel({instanceId,rendererOrigin:"self",repositoryPath});
    if (result?.error) throw result.error;
    if (!result?.url) throw Error("App did not open a page");
    pages.add(instanceId);
    const url = new URL(result.url);
    return {url:url.href,pageId:instanceId};
  },
  async close({pageId}) {
    if(typeof pageId!=="string"||!pageId)throw TypeError("Invalid pageId");
    const result=await closeApplicationPanel(pageId);
    if(result?.error)throw result.error;
    pages.delete(pageId);
    return {closed:true};
  },
  async shutdown() {
    for(const id of pages) { const result=await closeApplicationPanel(id);if(result?.error)throw result.error; }
    pages.clear();await stopApplication();
  }
});
