// Adapter for the existing vendor canvas and floating pill. The app's backend
// owns child allocation; Desktop supplies domain projection and selection.
type Conversation = {id:string;title:string;repositoryPath:string;chat_vendor?:{extension_id:string}}
type Repository = {path:string;name:string}
type Title = {conversationId:string;title:string}
type Surface = {conversationId:string;surfaceId:string;url:string}
export type EmbeddingProjection = {conversationIds:string[];selectedConversationId:string|null;selectionRevision:number;error:string|null}
type Snapshot = {conversations:Conversation[];repositories:Repository[];surfaces:Surface[];selectedConversationId:string|null;selectionRevision:number;error:string|null}
type Listener<T> = (value:T)=>void
export async function connectVendorChat(outlet:HTMLElement,base:string) {
  const response=await fetch(new URL('vendor/snapshot',base),{cache:'no-store'})
  if(!response.ok)throw Error('Vendor projection HTTP '+response.status)
  let snapshot=await response.json() as Snapshot
  const surface=document.createElement('section');surface.className='hh-vendor-chat-surface';surface.hidden=true;surface.setAttribute('aria-label','Chat Workspace');outlet.append(surface)
  const loading=document.createElement('div');loading.className='hh-vendor-chat-loading';loading.setAttribute('role','status');loading.textContent='Đang mở hội thoại…';loading.hidden=true;surface.append(loading)
  const warning=document.createElement('div');warning.className='hh-vendor-chat-warning';warning.setAttribute('role','alert');warning.hidden=true;outlet.append(warning)
  const report=(cause:unknown)=>{warning.hidden=false;warning.textContent=typeof cause==='object'&&cause!==null&&'message'in cause?String(cause.message):String(cause)}
  const conversations=new Set<Listener<Conversation[]>>(),repositories=new Set<Listener<Repository[]>>(),titles=new Set<Listener<Title>>(),embeddings=new Set<Listener<EmbeddingProjection>>()
  const frames=new Map<string,{descriptor:Surface;frame:HTMLIFrameElement;loaded:boolean}>();let selectedTitle:Title|undefined,mode:'chat'|'overlay'='overlay',disposed=false,displayedId:string|null=null
  const embeddingProjection=()=>({conversationIds:snapshot.surfaces.map(row=>row.conversationId),selectedConversationId:snapshot.selectedConversationId,selectionRevision:snapshot.selectionRevision,error:snapshot.error})
  function projectTitle(){const conversationId=snapshot.selectedConversationId,title=snapshot.conversations.find(row=>row.id===conversationId)?.title;if(conversationId&&title!==undefined&&(selectedTitle?.conversationId!==conversationId||selectedTitle.title!==title)){selectedTitle={conversationId,title};for(const listener of titles)listener(selectedTitle)}}
  function reflect(){
    const active=displayedId??snapshot.selectedConversationId
    const visible=mode==='chat'&&!!active
    surface.hidden=!visible;surface.inert=!visible
    for(const [id,{frame}]of frames){frame.hidden=!visible||id!==active;frame.inert=frame.hidden}
    loading.hidden=!visible||!!frames.get(active!)?.loaded||!!snapshot.error
    surface.setAttribute('aria-busy',String(!loading.hidden))
  }
  const sameChats=(a:Conversation[],b:Conversation[])=>a.length===b.length&&a.every((row,i)=>row.id===b[i]?.id&&row.title===b[i]?.title&&row.repositoryPath===b[i]?.repositoryPath)
  const sameRepos=(a:Repository[],b:Repository[])=>a.length===b.length&&a.every((row,i)=>row.path===b[i]?.path&&row.name===b[i]?.name)
  function apply(next:Snapshot){
    if(!Array.isArray(next.conversations)||!Array.isArray(next.repositories)||!Array.isArray(next.surfaces)||!Number.isSafeInteger(next.selectionRevision))throw Error('Invalid vendor projection')
    const previous=snapshot, chatsChanged=!sameChats(previous.conversations,next.conversations),reposChanged=!sameRepos(previous.repositories,next.repositories)
    const membershipChanged=previous.surfaces.length!==next.surfaces.length||previous.surfaces.some((row,i)=>row.conversationId!==next.surfaces[i]?.conversationId||row.surfaceId!==next.surfaces[i]?.surfaceId)
    const selectionChanged=previous.selectionRevision!==next.selectionRevision
    snapshot=next
    const desiredById=new Map(next.surfaces.map(row=>[row.conversationId,row]))
    for(const [id,current] of frames){const desired=desiredById.get(id);if(!desired||desired.surfaceId!==current.descriptor.surfaceId||desired.url!==current.descriptor.url){current.frame.remove();frames.delete(id)}}
    for(const descriptor of next.surfaces){
      if(frames.has(descriptor.conversationId))continue
      const url=new URL(descriptor.url)
      if(url.href!==descriptor.url||url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.hash||url.pathname!=='/index.html'||[...url.searchParams].length!==2||!(/^[a-f0-9]{64}$/.test(descriptor.surfaceId))||url.searchParams.get('hh_chat_surface')!==descriptor.surfaceId||!(/^[a-f0-9]{64}$/.test(url.searchParams.get('cap')??'')))throw Error('Invalid Chat child URL')
      const frame=document.createElement('iframe');frame.title='Chat Workspace';frame.referrerPolicy='no-referrer';frame.allow='clipboard-read; clipboard-write';frame.hidden=true
      const entry={descriptor,frame,loaded:false};frames.set(descriptor.conversationId,entry)
      frame.addEventListener('load',()=>{if(frames.get(descriptor.conversationId)===entry){entry.loaded=true;reflect()}})
      frame.src=descriptor.url;surface.append(frame)
    }
    if(next.error)report(next.error);else warning.hidden=true
    if(chatsChanged)for(const listener of conversations)listener(next.conversations)
    if(reposChanged)for(const listener of repositories)listener(next.repositories)
    if(chatsChanged||membershipChanged||selectionChanged||previous.error!==next.error)for(const listener of embeddings)listener(embeddingProjection())
    projectTitle();reflect()
  }
  apply(snapshot)
  const events=new EventSource(new URL('vendor/events',base))
  events.onmessage=event=>{try{apply(JSON.parse(event.data) as Snapshot)}catch(cause){report(cause)}}
  events.onerror=()=>{if(!disposed)report(Error('Mất kết nối dữ liệu giao diện extension'))}
  function subscribe<T>(set:Set<Listener<T>>,listener:Listener<T>,current:()=>T|undefined){set.add(listener);const value=current();if(value!==undefined)listener(value);return()=>{set.delete(listener)}}
  // Declarative same-origin navigation intent. Desktop cancels navigation on
  // the exact registered guest and handles it; no HTTP request to Desktop.
  // No optimistic Chat allocation/selection or synthetic create receipt.
  function intent(action:'open'|'create'|'close',key:'conversationId'|'repositoryPath',value:string){const url=new URL('chat/intent',base);url.searchParams.set('action',action);url.searchParams.set(key,value);window.location.assign(url.href)}
  const api={
    repositories:async()=>snapshot.repositories,
    async query(input?:{repositoryPath?:string}){return input?.repositoryPath?snapshot.conversations.filter(row=>row.repositoryPath===input.repositoryPath):snapshot.conversations},
    async list(input:{repositoryPath:string}){return api.query(input)},
    async getTitle(input:{conversationId:string}){return snapshot.conversations.find(row=>row.id===input.conversationId)?.title??'Hội thoại'},
    subscribeConversations:(listener:Listener<Conversation[]>)=>subscribe(conversations,listener,()=>snapshot.conversations),
    subscribeRepositories:(listener:Listener<Repository[]>)=>subscribe(repositories,listener,()=>snapshot.repositories),
    subscribeTitles:(listener:Listener<Title>)=>subscribe(titles,listener,()=>selectedTitle),
    subscribeEmbeddings:(listener:Listener<EmbeddingProjection>)=>subscribe(embeddings,listener,embeddingProjection),
    setPresentation(next:'chat'|'overlay',conversationId?:string){mode=next;displayedId=conversationId??null;reflect()},
    requestOpen:(conversationId:string)=>{snapshot={...snapshot,error:null};warning.hidden=true;reflect();intent('open','conversationId',conversationId)},
    requestCreate:(repositoryPath:string)=>{snapshot={...snapshot,error:null};warning.hidden=true;intent('create','repositoryPath',repositoryPath)},
    requestClose:(conversationId:string)=>intent('close','conversationId',conversationId),
  }
  return {api,dispose(){disposed=true;events.close();conversations.clear();repositories.clear();titles.clear();embeddings.clear();frames.clear();surface.remove();warning.remove()}}
}
