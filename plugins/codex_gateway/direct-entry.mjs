// OpenAI Codex standalone HTTP process.
import { randomUUID } from "node:crypto";
import { startHttp, stderrConsole, json } from "./dist/standalone-http.mjs";
import { vendorProjectionOperation } from "./dist/vendor-projection.mjs";
stderrConsole();
const { openApplicationPanel, closeApplicationPanel, stopApplication, applicationModels } = await import("./dist/backend/plugin.public.mjs");
const pages = new Set();
await startHttp({title:"OpenAI Codex",version:"1.0",description:"Codex OAuth Gateway: hướng dẫn đăng nhập và 7 model sở hữu bởi extension.",iconFile:new URL("./icon.svg",import.meta.url),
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
  async extra(req,res) {
    if(await vendorProjectionOperation(req,res))return true;
    if(req.method!=="GET"||req.url!=="/models")return false;
    const result=await applicationModels();
    if(result?.error)throw result.error;
    json(res,200,result.value??result);return true;
  },
  async shutdown() {
    for(const id of pages) { const result=await closeApplicationPanel(id);if(result?.error)throw result.error; }
    pages.clear();await stopApplication();
  }
});
