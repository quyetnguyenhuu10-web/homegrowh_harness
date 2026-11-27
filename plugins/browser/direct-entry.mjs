// Browser standalone HTTP process.
import { randomUUID } from "node:crypto";
import { startHttp, stderrConsole, json, readContext } from "./dist/standalone-http.mjs";
stderrConsole();
const { openApplicationPanel, closeApplicationPanel, stopApplication, browserNavigate, application } = await import("./dist/plugin.public.js");
const pages = new Set();
await startHttp({title:"Browser",version:"1.0",description:"Duyệt web và tìm kiếm trong tab riêng.",iconFile:new URL("./icon.svg",import.meta.url),
  async open(context) {
    if(context.query!==undefined&&typeof context.query!=="string")throw TypeError("Invalid query");
    const instanceId = randomUUID();
    const repositoryPath = context.repositoryPath;
    if (repositoryPath !== undefined && repositoryPath !== null && typeof repositoryPath !== "string") throw TypeError("Invalid repositoryPath");
    const result = await openApplicationPanel({instanceId,rendererOrigin:"self",repositoryPath});
    if (result?.error) throw result.error;
    if (!result?.url) throw Error("App did not open a page");
    pages.add(instanceId);
    const url = new URL(result.url);
    if (context.query !== undefined) {
      url.searchParams.set("query",context.query);
    }
    return {url:url.href,pageId:instanceId};
  },
  async extra(req,res) {
    if(req.method==="GET"&&req.url==="/recent-searches"){
      const result=await application.request("recent_searches");if(result?.error)throw result.error;json(res,200,result);return true;
    }
    if(req.method==="POST"&&req.url==="/navigate"){
      const {pageId,query}=await readContext(req);
      if(!pages.has(pageId)||typeof query!=="string"){json(res,400,{error:"Invalid Browser page or query"});return true;}
      const result=await browserNavigate(pageId,query);if(result?.error)throw result.error;json(res,200,result);return true;
    }
    return false;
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
