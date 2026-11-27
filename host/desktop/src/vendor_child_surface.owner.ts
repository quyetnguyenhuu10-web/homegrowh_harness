import { extensionChatChildUrl } from "../../renderer/src/extension_surface.contract.js"

type Child={surfaceId:string;url:string;conversationId:string}
type Result={value:unknown;error:unknown}
type Page={id:string;pageId:string}
type Catalog={conversations:unknown[];repositories:unknown[]}
const key=(page:Page)=>JSON.stringify([page.id,page.pageId])
const checked=(result:Result)=>{if(result.error)throw result.error;return result.value}
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value)
export const isVendorExtension=(id:string)=>id==="codex-gateway"||id==="antigravity"

/** Desktop owns catalog projection and page-bound presentation admission.
 * The vendor app owns its child allocation and release. */
export function createVendorChildSurfaceOwner(deps:{
  describe(surfaceId:string):Promise<unknown>
  request(id:string,endpoint:string,input:unknown):Promise<Result>
  conversation(id:string,action:string,input:object):Promise<Result>
}){
  const pages=new Map<string,{children:Map<string,Child>;selected?:string;pending?:{conversationId:string;verified?:Child};tail:Promise<void>;closing:boolean;
    catalog?:Catalog;catalogTask?:Promise<void>;catalogDirty:boolean;projectionTail:Promise<void>}>()
  const entry=(page:Page)=>{
    if(!isVendorExtension(page.id))throw Error("Not a vendor extension")
    let state=pages.get(key(page))
    if(!state){state={children:new Map(),tail:Promise.resolve(),closing:false,catalogDirty:false,projectionTail:Promise.resolve()};pages.set(key(page),state)}
    return state
  }
  const enqueue=<T,>(state:ReturnType<typeof entry>,task:()=>Promise<T>)=>{
    const result=state.tail.then(task)
    state.tail=result.then(()=>undefined,()=>undefined)
    return result
  }
  const authorized=async(page:Page,conversationId:string)=>{
    const value=checked(await deps.conversation(page.id,"authorize",{conversationId}))
    if(!record(value)||value.id!==conversationId||!record(value.chat_vendor)||value.chat_vendor.extension_id!==page.id)
      throw Error("Conversation does not match vendor page")
    return value
  }
  const call=async(page:Page,endpoint:string,input:object,receipt:string)=>{
    const value=checked(await deps.request(page.id,endpoint,{pageId:page.pageId,...input}))
    if(!record(value)||value[receipt]!==true)throw Error("Invalid vendor operation receipt")
    return value
  }
  const loadCatalog=async(page:Page):Promise<Catalog>=>{
    const [conversations,repositories]=await Promise.all([
      deps.conversation(page.id,"query",{}).then(checked),
      deps.conversation(page.id,"repositories",{}).then(checked),
    ])
    if(!Array.isArray(conversations)||!conversations.every(value=>record(value)&&typeof value.id==="string"&&
      record(value.chat_vendor)&&value.chat_vendor.extension_id===page.id)||!Array.isArray(repositories))
      throw Error("Invalid vendor catalog")
    return {conversations,repositories}
  }
  const publish=(state:ReturnType<typeof entry>,task:()=>Promise<void>)=>{
    const next=state.projectionTail.then(task)
    state.projectionTail=next.catch(()=>undefined)
    return next
  }
  const project=(page:Page,state:ReturnType<typeof entry>)=>{
    if(state.closing)return Promise.resolve()
    state.catalogDirty=true
    if(state.catalogTask)return state.catalogTask
    const task=(async()=>{
      while(state.catalogDirty&&!state.closing){
        state.catalogDirty=false
        const next=await loadCatalog(page)
        await publish(state,async()=>{
          if(state.closing||JSON.stringify(state.catalog)===JSON.stringify(next))return
          await call(page,"chat_projection",next,"updated")
          state.catalog=next
        })
      }
    })().finally(()=>{if(state.catalogTask===task)state.catalogTask=undefined})
    state.catalogTask=task
    return task
  }
  const reportError=(page:Page,state:ReturnType<typeof entry>,cause:unknown)=>publish(state,async()=>{
    if(state.closing)return
    const catalog=state.catalog??await loadCatalog(page)
    if(state.closing)return
    const message=(record(cause)&&typeof cause.message==="string"?cause.message:String(cause)).slice(0,8192)
    await call(page,"chat_projection",{...catalog,selectedConversationId:state.selected??null,error:message},"updated")
    state.catalog=catalog
  })
  const withError=async<T,>(page:Page,state:ReturnType<typeof entry>,task:()=>Promise<T>):Promise<T>=>{
    try{return await task()}
    catch(cause){
      try{await reportError(page,state,cause)}
      catch(reportCause){throw new AggregateError([cause,reportCause],"Vendor operation and error projection failed")}
      throw cause
    }
  }
  const claimedElsewhere=(page:Page,url:string)=>{
    for(const [id,state] of pages)if(id!==key(page)&&
      (state.pending?.verified?.url===url||[...state.children.values()].some(child=>child.url===url)))return true
    return false
  }
  return {
    project(page:Page){
      const state=entry(page)
      return project(page,state)
    },
    reportError(page:Page,cause:unknown){
      const state=pages.get(key(page))
      return state?enqueue(state,()=>reportError(page,state,cause)):Promise.resolve()
    },
    async create(page:Page,repositoryPath:string){
      const state=entry(page)
      return enqueue(state,async()=>{
        if(state.closing)throw Error("Vendor page is closing")
        const repositories=checked(await deps.conversation(page.id,"repositories",{}))
        if(!Array.isArray(repositories)||!repositories.some(row=>record(row)&&row.path===repositoryPath))
          throw Error("Repository is outside vendor catalog")
        const created=checked(await deps.conversation(page.id,"create",{repositoryPath}))
        if(!record(created)||typeof created.conversationId!=="string")throw Error("Invalid conversation creation receipt")
        return authorized(page,created.conversationId)
      })
    },
    authorize:authorized,
    allows(page:Page,url:string){
      const state=pages.get(key(page))
      return !!state&&!state.closing&&(state.pending?.verified?.url===url||[...state.children.values()].some(child=>child.url===url))
    },
    async verify(page:Page,url:string){
      const state=pages.get(key(page))
      if(!state||state.closing||!extensionChatChildUrl(page.id,url)||claimedElsewhere(page,url))return false
      const surfaceId=new URL(url).searchParams.get("hh_chat_surface")!
      const value=await deps.describe(surfaceId)
      if(!record(value)||value.surfaceId!==surfaceId||value.url!==url||value.owner!==page.id||value.pageId!==page.pageId||
        typeof value.conversationId!=="string"||state.closing||pages.get(key(page))!==state||claimedElsewhere(page,url))return false
      const existing=state.children.get(value.conversationId)
      if(existing?.url===url&&existing.surfaceId===surfaceId)return true
      const pending=state.pending
      if(pending?.conversationId!==value.conversationId||(pending.verified&&pending.verified.url!==url))return false
      pending.verified={surfaceId,url,conversationId:value.conversationId}
      return true
    },
    select(page:Page,conversationId:string){
      const state=entry(page)
      if(state.closing)return Promise.reject(Error("Vendor page is closing"))
      return enqueue(state,()=>withError(page,state,async()=>{
        if(state.closing)throw Error("Vendor page is closing")
        await authorized(page,conversationId)
        if(state.closing)throw Error("Vendor page is closing")
        state.pending={conversationId}
        try{
          const receipt=await call(page,"embed_chat",{conversationId},"embedded")
          const url=extensionChatChildUrl(page.id,receipt.url),surfaceId=receipt.surfaceId
          if(!url||typeof surfaceId!=="string"||new URL(url).searchParams.get("hh_chat_surface")!==surfaceId||
            state.closing||claimedElsewhere(page,url)||state.pending.verified&&state.pending.verified.url!==url)
            throw Error("Invalid or superseded vendor Chat receipt")
          const verifiedUrl=()=>state.pending?.verified?.url
          if(!verifiedUrl()){
            const value=await deps.describe(surfaceId)
            if(!record(value)||value.surfaceId!==surfaceId||value.url!==url||value.owner!==page.id||value.pageId!==page.pageId||
              value.conversationId!==conversationId||state.closing||claimedElsewhere(page,url)||
              verifiedUrl()!==undefined&&verifiedUrl()!==url)
              throw Error("Vendor Chat receipt does not match frontend allocation")
          }
          state.children.set(conversationId,{surfaceId,url,conversationId});state.selected=conversationId
        }finally{
          state.pending=undefined
        }
      }))
    },
    detach(page:Page,conversationId:string){
      const state=entry(page)
      return enqueue(state,()=>withError(page,state,async()=>{
        if(state.closing)throw Error("Vendor page is closing")
        await authorized(page,conversationId)
        const current=state.children.get(conversationId)
        if(!current)return
        await call(page,"detach_chat",{conversationId},"detached")
        state.children.delete(conversationId)
        if(state.selected===conversationId)state.selected=undefined
      }))
    },
    async close(page:Page){
      const state=pages.get(key(page))
      if(!state)return
      state.closing=true
      await enqueue(state,async()=>{
        await state.catalogTask?.catch(()=>undefined)
        await state.projectionTail
        state.children.clear();state.selected=undefined;state.pending=undefined
        pages.delete(key(page))
      })
    },
  }
}
