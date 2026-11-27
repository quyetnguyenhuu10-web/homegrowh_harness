// Desktop supplies domain projections and selection. The vendor page owns its
// child presentation allocations through the independent Chat Frontend API.
const pages = new Map();
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/u.test(value);
const path = value => typeof value === 'string' && value.length > 0 && value.length <= 32768 && !/[\x00-\x1f]/u.test(value);
const hex = /^[a-f0-9]{64}$/u;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
function frontendConfig() {
  const origin=process.env.HH_VENDOR_FRONTEND_ORIGIN, grant=process.env.HH_VENDOR_FRONTEND_GRANT;
  if(typeof origin!=='string'||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin)||new URL(origin).origin!==origin||typeof grant!=='string'||!hex.test(grant)) throw Error('Vendor Chat Frontend capability unavailable');
  return {origin,grant};
}
async function frontendRequest(pageId,method,route,input) {
  const {origin,grant}=frontendConfig();
  return fetch(origin+route,{method,redirect:'error',headers:{Authorization:'Bearer '+grant,'X-HH-Extension-Page':pageId,...(input?{'Content-Type':'application/json'}:{})},...(input?{body:JSON.stringify(input)}:{}),signal:AbortSignal.timeout(30000)});
}
async function removeSurface(pageId,surfaceId) {
  const response=await frontendRequest(pageId,'DELETE','/v1/surfaces/'+surfaceId);
  if(response.status!==204&&response.status!==404)throw Error('Chat Frontend detach failed (HTTP '+response.status+')');
}
function childUrl(raw, surfaceId) {
  if (typeof raw !== 'string' || !hex.test(surfaceId)) throw Error('Invalid Chat surface identity');
  const url = new URL(raw);
  if (url.href !== raw || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.hash || url.pathname !== '/index.html' || [...url.searchParams].length !== 2 || url.searchParams.get('hh_chat_surface') !== surfaceId || !hex.test(url.searchParams.get('cap') ?? ''))
    throw Error('Expected exact capability-bearing loopback Chat URL');
  return raw;
}
export function createVendorChatPage(extensionId, pageId) {
  if (!['codex-gateway','antigravity'].includes(extensionId) || typeof pageId!=='string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(pageId) || pages.has(pageId)) throw Error('Invalid vendor page identity');
  let closed = false, closing = false, queue = Promise.resolve(), closeTask, selectedConversationId = null, selectionRevision = 0, error = null;
  let conversations = [], repositories = [];
  const surfaces = new Map(), streams = new Set(), pendingCleanup = new Set();
  function serialize(task) { const next=queue.then(task);queue=next.catch(()=>{});return next; }
  const snapshot = () => ({conversations,repositories,surfaces:[...surfaces.values()],selectedConversationId,selectionRevision,error});
  function send(stream) {
    if (stream.destroyed || !stream.write('data: '+JSON.stringify(snapshot())+'\n\n')) stream.destroy();
  }
  function publish() { for (const stream of streams) send(stream); }
  function select(value,force=false) { if(force||selectedConversationId!==value){selectedConversationId = value; ++selectionRevision;} }
  const owner = {
    handle(req,res,route,origin) {
      if (!['vendor/snapshot','vendor/events'].includes(route)) return false;
      if (closed || closing || req.method !== 'GET' || req.headers.host !== new URL(origin).host || req.headers['sec-fetch-site'] !== 'same-origin' || (req.headers.origin !== undefined && req.headers.origin !== origin) || new URL(req.url,origin).search) {
        res.writeHead(403);res.end();return true;
      }
      if (route === 'vendor/events') {
        res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
        streams.add(res);res.once('close',()=>streams.delete(res));send(res);
      } else {
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(snapshot()));
      }
      return true;
    },
    operation(route,input) { return serialize(async()=>{
      if (closed || closing) throw Error('Vendor page closed');
      if (route === '/chat/embed') {
        if (!exact(input,['pageId','conversationId']) || !id(input.conversationId)) throw Error('Invalid embed input');
        let descriptor=surfaces.get(input.conversationId);
        if(!descriptor){
          // A failed cleanup is retained until it can be acknowledged by Frontend.
          for(const surfaceId of pendingCleanup){await removeSurface(pageId,surfaceId);pendingCleanup.delete(surfaceId);}
          const response=await frontendRequest(pageId,'POST','/v1/surfaces',{conversationId:input.conversationId});
          if(response.status!==201)throw Error('Chat Frontend allocation failed (HTTP '+response.status+')');
          const receipt=await response.json();
          const known=typeof receipt?.surfaceId==='string'&&hex.test(receipt.surfaceId);
          const duplicate=known&&[...pages.values()].some(page=>page.hasSurface(receipt.surfaceId));
          if(known&&!duplicate)pendingCleanup.add(receipt.surfaceId);
          try{
            if(!exact(receipt,['surfaceId','url','pid'])||!known||duplicate||!Number.isSafeInteger(receipt.pid)||receipt.pid<=0)throw Error('Invalid Chat Frontend allocation receipt');
            const url=childUrl(receipt.url,receipt.surfaceId);
            if(new URL(url).origin===frontendConfig().origin)throw Error('Chat child must have its own origin');
            if(closing)throw Error('Vendor page closed during allocation');
            descriptor={conversationId:input.conversationId,surfaceId:receipt.surfaceId,url};
            surfaces.set(input.conversationId,descriptor);pendingCleanup.delete(receipt.surfaceId);
          }catch(cause){
            if(known&&!duplicate){try{await removeSurface(pageId,receipt.surfaceId);pendingCleanup.delete(receipt.surfaceId);}catch(cleanup){throw new AggregateError([cause,cleanup],'Chat allocation and cleanup failed');}}
            throw cause;
          }
        }
        select(input.conversationId,true);error=null;publish();return {embedded:true,surfaceId:descriptor.surfaceId,url:descriptor.url};
      }
      if (route === '/chat/detach') {
        if (!exact(input,['pageId','conversationId']) || !id(input.conversationId)) throw Error('Invalid detach input');
        const current=surfaces.get(input.conversationId);
        if (current) {await removeSurface(pageId,current.surfaceId);surfaces.delete(input.conversationId);if(selectedConversationId===input.conversationId)select(null);publish();}
        return {detached:true};
      }
      if (route !== '/chat/projection' || !exact(input,['pageId','conversations','repositories','selectedConversationId','error'])) throw Error('Invalid projection input');
      if (!Array.isArray(input.conversations) || !Array.isArray(input.repositories)) throw Error('Expected complete conversation and repository snapshots');
      if (input.selectedConversationId!==undefined && input.selectedConversationId!==null && !id(input.selectedConversationId)) throw Error('Invalid selected conversation');
      if (input.error!==undefined && input.error!==null && (typeof input.error!=='string'||input.error.length>8192)) throw Error('Invalid projection error');
      const repoIds=new Set(),chatIds=new Set();
      const nextRepos=input.repositories.map(row=>{
        if (!exact(row,['path','name'])||!path(row.path)||typeof row.name!=='string'||repoIds.has(row.path)) throw Error('Invalid repository projection');
        repoIds.add(row.path);return {path:row.path,name:row.name};
      });
      const nextChats=[];
      for (const row of input.conversations) {
        if (!row||!id(row.id)||!path(row.repositoryPath)||typeof row.title!=='string'||chatIds.has(row.id)) throw Error('Invalid conversation projection');
        chatIds.add(row.id);
        if(row.chat_vendor!==undefined && row.chat_vendor?.extension_id!==extensionId) continue;
        nextChats.push({id:row.id,title:row.title,repositoryPath:row.repositoryPath,chat_vendor:{extension_id:extensionId}});
      }
      conversations=nextChats;repositories=nextRepos;if(input.error!==undefined)error=input.error;
      if (input.selectedConversationId!==undefined) select(input.selectedConversationId);
      publish();return {updated:true};
    }); },
    hasSurface(surfaceId){return pendingCleanup.has(surfaceId)||[...surfaces.values()].some(row=>row.surfaceId===surfaceId);},
    close() {
      if(closed)return Promise.resolve();if(closeTask)return closeTask;closing=true;
      for(const stream of streams)stream.destroy();streams.clear();
      closeTask=serialize(async()=>{
        const failures=[];
        for(const [conversationId,row] of surfaces){try{await removeSurface(pageId,row.surfaceId);surfaces.delete(conversationId);}catch(cause){failures.push(cause);}}
        for(const surfaceId of pendingCleanup){try{await removeSurface(pageId,surfaceId);pendingCleanup.delete(surfaceId);}catch(cause){failures.push(cause);}}
        if(failures.length)throw new AggregateError(failures,'Vendor Chat surface cleanup failed');
        closed=true;pages.delete(pageId);
      }).finally(()=>{closeTask=undefined;});
      return closeTask;
    }
  };
  pages.set(pageId,owner);return owner;
}
export async function vendorProjectionOperation(req,res) {
  const route=req.url;
  if (!['/chat/embed','/chat/detach','/chat/projection'].includes(route))return false;
  const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  try {
    if(req.method!=='POST'||!String(req.headers['content-type']??'').startsWith('application/json'))throw Error('Expected POST JSON');
    let bytes=0;const chunks=[];
    for await(const chunk of req){bytes+=chunk.length;if(bytes>1024*1024)throw Error('Projection exceeds size limit');chunks.push(chunk);}
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!id(input?.pageId))throw Error('Invalid page ID');
    const page=pages.get(input.pageId);if(!page)throw Error('Unknown vendor page');
    reply(200,await page.operation(route,input));
  }catch(cause){reply(400,{error:cause?.message??String(cause)});}
  return true;
}
