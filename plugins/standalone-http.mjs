// Shared HTTP mechanics only. Each executable supplies its own title, icon,
// open implementation and optional domain HTTP handler. No plugin registry.
import { createServer } from "node:http";
import { Console } from "node:console";
import { readFile } from "node:fs/promises";

export function stderrConsole() {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
}
export function json(res, status, value) {
  res.writeHead(status, {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
  res.end(JSON.stringify(value));
}
export async function readContext(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) throw new RangeError("Context exceeds 64 KiB");
    chunks.push(chunk);
  }
  if (!length) return {};
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new TypeError("Expected JSON context");
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected context object");
  return value;
}
export async function startHttp({title, iconFile, version, description, open, close, extra, shutdown}) {
  const icon = await readFile(iconFile);
  let origin, stopping = false, inFlight = Promise.resolve();
  const server = createServer((req,res) => {
    const route = req.url;
    if (req.headers.host !== new URL(origin).host) { json(res,403,{error:"Invalid local authority"}); return; }
    if (stopping) { json(res,503,{error:"Application stopping"}); return; }
    if (req.method === "GET" && route === "/info") { json(res,200,{title,icon:origin+"/icon.svg",...(version?{version}:{}),...(description?{description}:{})}); return; }
    if (req.method === "GET" && route === "/icon.svg") {
      res.writeHead(200,{"Content-Type":"image/svg+xml","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'"});
      res.end(icon);return;
    }
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      json(res,403,{error:"Local HTTP request required"}); return;
    }
    if (req.method === "POST" && route === "/open") {
      // Serialize new document creation, not application business requests.
      const task = inFlight.then(async () => {
        let context;
        try { context = await readContext(req); }
        catch (cause) { json(res,400,{error:String(cause)}); return; }
        try {
          const result = await open(context);
          const url = new URL(result.url);
          if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) throw Error("Application returned a non-loopback URL");
          if(typeof result.pageId!=="string"||!result.pageId)throw Error("Application returned an invalid pageId");
          json(res,200,{url:url.href,pageId:result.pageId});
        } catch (cause) {
          console.error("Open failed:",cause);
          json(res,500,{error:typeof cause?.message==="string"?cause.message:String(cause)});
        }
      });
      inFlight = task.catch(cause=>{console.error(cause);res.destroy();});
      return;
    }
    if (req.method === "POST" && route === "/close") {
      const task = inFlight.then(async () => {
        let context;
        try { context = await readContext(req); }
        catch (cause) { json(res,400,{error:String(cause)}); return; }
        if(typeof context.pageId!=="string"||!context.pageId){json(res,400,{error:"Invalid pageId"});return;}
        try { json(res,200,await close(context)); }
        catch(cause){console.error(cause);json(res,500,{error:cause?.message??String(cause)});}
      });
      inFlight=task.catch(cause=>{console.error(cause);res.destroy();});
      return;
    }
    if (extra) {
      void Promise.resolve().then(()=>extra(req,res)).then(handled=>{
        if (!handled && !res.headersSent) json(res,404,{error:"Not found"});
      }).catch(cause=>{console.error(cause);if(!res.headersSent)json(res,500,{error:String(cause)});else res.destroy();});
      return;
    }
    json(res,404,{error:"Not found"});
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  await new Promise((done,fail)=>{
    server.once("error",fail);
    server.listen(0,"127.0.0.1",()=>{server.off("error",fail);done();});
  });
  origin = "http://127.0.0.1:"+server.address().port;
  const stop = async () => {
    if(stopping)return;
    stopping=true;
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await inFlight;
    await shutdown?.();
  };
  const requestStop = () => {
    if (stopping) return;
    process.stdin.pause();
    void stop().then(()=>{process.exitCode=0;},cause=>{console.error(cause);process.exitCode=1;});
  };
  for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,requestStop);
  // The manager owns the write end. EOF is a shutdown signal only, not an
  // RPC channel. Keep stdin flowing so pipe closure is observed promptly.
  process.stdin.once("end",requestStop);
  process.stdin.once("error",requestStop);
  process.stdin.resume();
  process.stdout.write(JSON.stringify({origin})+"\n");
}
