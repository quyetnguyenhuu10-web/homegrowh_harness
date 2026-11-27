import {test,expect} from "bun:test"
import {createVendorChildSurfaceOwner} from "../src/vendor_child_surface.owner.js"
import {extensionVendorIntent} from "../../renderer/src/extension_surface.contract.js"

test("Vendor owns allocation; Desktop forwards selection and verifies exact page grants even before receipt",async()=>{
  const calls:{id:string;endpoint:string;input:unknown}[]=[]
  const actions:string[]=[]
  const page={id:"codex-gateway",pageId:"page-one"}
  const row=(id:string)=>({id,title:id,repositoryPath:"D:/repo",chat_vendor:{extension_id:"codex-gateway"}})
  const ok=(value:unknown)=>({value,error:null})
  const children=["one","two"].map((conversationId,index)=>{
    const surfaceId=(index===0?"a":"b").repeat(64)
    return {surfaceId,conversationId,owner:page.id,pageId:page.pageId,url:"http://127.0.0.1:"+(39001+index)+"/index.html?hh_chat_surface="+surfaceId+"&cap="+"c".repeat(64)}
  })
  const owner=createVendorChildSurfaceOwner({
    async describe(surfaceId){return children.find(child=>child.surfaceId===surfaceId)},
    async conversation(_id,action,input){
      actions.push(action)
      if(action==="authorize")return ok(row((input as {conversationId:string}).conversationId))
      if(action==="repositories")return ok([{path:"D:/repo",name:"repo"}])
      return ok([row("one"),row("two")])
    },
    async request(id,endpoint,input){
      calls.push({id,endpoint,input})
      if(endpoint==="embed_chat"){
        const child=children.find(item=>item.conversationId===(input as {conversationId:string}).conversationId)!
        expect(await owner.verify(page,child.url.replace("c".repeat(64),"d".repeat(64)))).toBe(false)
        expect(await owner.verify(page,child.url)).toBe(true)
        expect(owner.allows(page,child.url)).toBe(true)
        return ok({embedded:true,surfaceId:child.surfaceId,url:child.url})
      }
      return ok({[endpoint==="detach_chat"?"detached":"updated"]:true})
    },
  })
  await owner.project(page)
  await owner.select(page,"one")
  await owner.select(page,"two")
  await owner.select(page,"one")
  expect(actions).toEqual(["query","repositories","authorize","authorize","authorize"])
  expect(calls.filter(call=>call.endpoint==="chat_projection")).toHaveLength(1)
  expect(calls.filter(call=>call.endpoint==="embed_chat").map(call=>call.input)).toEqual(
    ["one","two","one"].map(conversationId=>({pageId:page.pageId,conversationId})))
  for(const child of children){
    expect(owner.allows(page,child.url)).toBe(true)
    expect(await owner.verify({...page,pageId:"other"},child.url)).toBe(false)
    expect(await owner.verify({...page,id:"antigravity"},child.url)).toBe(false)
  }
  await owner.detach(page,"two")
  expect(calls.filter(call=>call.endpoint==="chat_projection")).toHaveLength(1)
  expect(calls.find(call=>call.endpoint==="detach_chat")?.input).toEqual({pageId:page.pageId,conversationId:"two"})
  expect(owner.allows(page,children[1]!.url)).toBe(false)
  expect(await owner.verify(page,children[1]!.url)).toBe(false)
  expect(owner.allows(page,children[0]!.url)).toBe(true)
  await owner.close(page)
  expect(owner.allows(page,children[0]!.url)).toBe(false)
})

test("Reject a valid frontend allocation from another page before and after the embed receipt",async()=>{
  const page={id:"codex-gateway",pageId:"page-one"}
  const surfaceId="a".repeat(64),url="http://127.0.0.1:39001/index.html?hh_chat_surface="+surfaceId+"&cap="+"c".repeat(64)
  const row={id:"one",title:"one",repositoryPath:"D:/repo",chat_vendor:{extension_id:page.id}}
  const ok=(value:unknown)=>({value,error:null})
  for(const wrongPage of ["page-two",undefined]){
    const owner=createVendorChildSurfaceOwner({
      async describe(){return {surfaceId,url,owner:page.id,conversationId:row.id,pageId:wrongPage}},
      async conversation(_id,action){return ok(action==="authorize"?row:action==="query"?[row]:[{path:"D:/repo",name:"repo"}])},
      async request(_id,endpoint,input){
        if(endpoint==="chat_projection"){
          expect(input).toMatchObject({pageId:page.pageId,selectedConversationId:null,error:"Vendor Chat receipt does not match frontend allocation"})
          return ok({updated:true})
        }
        expect(await owner.verify(page,url)).toBe(false)
        expect(owner.allows(page,url)).toBe(false)
        return ok({embedded:true,surfaceId,url})
      },
    })
    await expect(owner.select(page,row.id)).rejects.toThrow("Vendor Chat receipt does not match frontend allocation")
    expect(owner.allows(page,url)).toBe(false)
  }
})

test("Catalog refresh does not block selection, coalesces bursts, and errors keep the valid selection",async()=>{
  const page={id:"codex-gateway",pageId:"page-one"}
  const surfaceId="a".repeat(64),url="http://127.0.0.1:39001/index.html?hh_chat_surface="+surfaceId+"&cap="+"c".repeat(64)
  const row={id:"one",title:"one",repositoryPath:"D:/repo",chat_vendor:{extension_id:page.id}}
  const ok=(value:unknown)=>({value,error:null})
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  let queryCount=0,embedded=0
  const projections:unknown[]=[]
  const owner=createVendorChildSurfaceOwner({
    async describe(){return {surfaceId,url,owner:page.id,conversationId:row.id,pageId:page.pageId}},
    async conversation(_id,action,input){
      if(action==="authorize"){
        if((input as {conversationId:string}).conversationId!==row.id)throw Error("Not authorized")
        return ok(row)
      }
      if(action==="query"){
        ++queryCount
        if(queryCount===2)await gate
        return ok([row])
      }
      return ok([{path:"D:/repo",name:"repo"}])
    },
    async request(_id,endpoint,input){
      if(endpoint==="embed_chat"){++embedded;return ok({embedded:true,surfaceId,url})}
      projections.push(input);return ok({updated:true})
    },
  })
  await owner.project(page)
  const slow=owner.project(page)
  const burst=Array.from({length:8},()=>owner.project(page))
  expect(burst.every(task=>task===slow)).toBe(true)
  try{
    const start=performance.now()
    await owner.select(page,row.id)
    expect(performance.now()-start).toBeLessThan(250)
    expect(embedded).toBe(1)
    expect(queryCount).toBe(2)
    expect(projections).toHaveLength(1)
    await expect(owner.select(page,"denied")).rejects.toThrow("Not authorized")
    expect(projections.at(-1)).toMatchObject({selectedConversationId:row.id,error:"Not authorized"})
    expect(owner.allows(page,url)).toBe(true)
    await owner.reportError(page,Error("Intent failed"))
    expect(projections.at(-1)).toMatchObject({selectedConversationId:row.id,error:"Intent failed"})
  }finally{release();await slow}
  expect(queryCount).toBe(3)
  expect(projections).toHaveLength(3)
})

test("UI intent must match the exact registered provider page capability",()=>{
  const base="http://127.0.0.1:39001/"+"a".repeat(48)+"/"
  const page=base+"panel.html"
  expect(extensionVendorIntent("codex-gateway",page,base+"chat/intent?action=open&conversationId=one")).toEqual({action:"open",conversationId:"one"})
  expect(extensionVendorIntent("antigravity",page,base+"chat/intent?action=create&repositoryPath=D%3A%2Frepo")).toEqual({action:"create",repositoryPath:"D:/repo"})
  expect(extensionVendorIntent("browser",page,base+"chat/intent?action=open&conversationId=one")).toBeUndefined()
  expect(extensionVendorIntent("codex-gateway",page,base.replace("a".repeat(48),"b".repeat(48))+"chat/intent?action=open&conversationId=one")).toBeUndefined()
  expect(extensionVendorIntent("codex-gateway",page,base+"chat/intent?action=open&conversationId=one&conversationId=two")).toBeUndefined()
})
