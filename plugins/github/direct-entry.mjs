// Git View standalone HTTP process.
import { randomUUID } from "node:crypto";
import { startHttp, stderrConsole, json, readContext } from "./dist/standalone-http.mjs";
stderrConsole();
const { openApplicationPanel, closeApplicationPanel, stopApplication, application } = await import("./dist/plugin.cjs");
const pages = new Map();
let activeContext = {conversationId:null,repositoryPath:null};
await startHttp({title:"Git View",version:"1.0",description:"Code Diff, Tree Explorer và lịch sử thay đổi repository.",iconFile:new URL("./icon.svg",import.meta.url),
  async open(context) {
    const instanceId = randomUUID();
    const conversationId = context.conversationId ?? null;
    if(conversationId!==null&&typeof conversationId!=="string")throw TypeError("Invalid conversationId");
    const repositoryPath = context.repositoryPath === undefined && activeContext.conversationId===conversationId ? activeContext.repositoryPath : context.repositoryPath;
    if (repositoryPath !== undefined && repositoryPath !== null && typeof repositoryPath !== "string") throw TypeError("Invalid repositoryPath");
    const result = await openApplicationPanel({instanceId,rendererOrigin:"self",repositoryPath});
    if (result?.error) throw result.error;
    if (!result?.url) throw Error("App did not open a page");
    pages.set(instanceId,{conversationId,repositoryPath:repositoryPath??null});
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
    if(req.method!=="POST"||!["/repository/update","/overview"].includes(req.url))return false;
    const context=await readContext(req);
    const {conversationId,repositoryPath,pageId}=context;
    if((conversationId!==null&&typeof conversationId!=="string")||(repositoryPath!==null&&(typeof repositoryPath!=="string"||!repositoryPath))||(pageId!==undefined&&(typeof pageId!=="string"||!pages.has(pageId)))){json(res,400,{error:"Invalid repository context"});return true;}
    if(req.url==="/overview") {
      const target=pageId ? pages.get(pageId) : undefined;
      if(target&&target.repositoryPath===repositoryPath&&target.conversationId===conversationId){
        const summary=await application.request("overview",{instanceId:pageId});
        if(summary?.error)throw summary.error;
        if(summary?.state==="ready"){json(res,200,summary);return true;}
      }
      const summary=await application.request("overview_context",{repositoryPath});
      if(summary?.error)throw summary.error;
      json(res,200,summary);return true;
    }
    const targets=pageId?[pageId]:[...pages].filter(([,value])=>value.conversationId===conversationId).map(([id])=>id);
    for(const id of targets){
      const result=await application.request("set_repository",{instanceId:id,repositoryPath});
      if(result?.error)throw result.error;
      pages.set(id,{conversationId,repositoryPath});
    }
    activeContext={conversationId,repositoryPath};
    json(res,200,{updated:true});return true;
  },
  async shutdown() {
    for(const id of pages.keys()) { const result=await closeApplicationPanel(id);if(result?.error)throw result.error; }
    pages.clear();await stopApplication();
  }
});
