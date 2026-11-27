import {test,expect} from "bun:test"
import {extensionSurface,extensionUrl,extensionList,extensionOpenContext,extensionHandle,extensionSurfaceBounds,extensionSurfaceAllows,extensionChatChildUrl} from "../../renderer/src/extension_surface.contract.js"

const receipt={id:"camera",handle:"local-surface-1",url:"http://127.0.0.1:38901/panel"}
test("only explicit loopback application URLs enter local surfaces",()=>{
  expect(extensionSurface(receipt)).toEqual(receipt)
  for(const url of ["file:///a","http://localhost:38901/panel","http://127.1:38901/panel",
    "http://2130706433:38901/panel","http://127.0.0.1/panel","http://127.0.0.1:38901@evil.test/",
    "http://127.0.0.1:38901\\evil","http://127.0.0.1:38901/panel#fragment","http://127.0.0.1:65536/"])
    expect(()=>extensionUrl(url)).toThrow()
  expect(()=>extensionSurface({...receipt,script:"injected.js"})).toThrow()
  expect(()=>extensionHandle("../../other")).toThrow()
})
test("list and open consume only title/icon and explicit application context",()=>{
  const info={id:"camera",title:"Camera from HTTP",icon:"http://127.0.0.1:38901/icon.svg"}
  expect(extensionList([info])).toEqual([info])
  expect(()=>extensionList([info,info])).toThrow()
  expect(()=>extensionList([{...info,icon:"https://example.com/icon.svg"}])).toThrow()
  const input={id:"camera",repositoryPath:"D:/repo",conversationId:"conv",query:"a b"}
  expect(extensionOpenContext(input)).toEqual(input)
  expect(extensionOpenContext({id:"camera"})).toEqual({id:"camera"})
  expect(()=>extensionOpenContext({...input,operation:"close"})).toThrow()
})
test("geometry rejects nonfinite and negative dimensions; guest navigation cannot escape origin",()=>{
  const bounds={x:1.25,y:2,width:320,height:400,visible:true}
  expect(extensionSurfaceBounds(bounds)).toEqual(bounds)
  expect(()=>extensionSurfaceBounds({...bounds,borderRadius:16})).toThrow()
  expect(()=>extensionSurfaceBounds({...bounds,width:NaN})).toThrow()
  expect(()=>extensionSurfaceBounds({...bounds,height:-1})).toThrow()
  expect(()=>extensionSurfaceBounds({...bounds,visible:1})).toThrow()
  const origin=new URL(receipt.url).origin
  expect(extensionSurfaceAllows(origin,receipt.url)).toBe(true)
  for(const url of ["https://127.0.0.1:38901/","http://127.0.0.1:38902/","https://example.com/",
    "file:///etc/passwd","http://user@127.0.0.1:38901/"])
    expect(extensionSurfaceAllows(origin,url)).toBe(false)
})
test("only exact capability-bearing loopback child URLs are eligible for provider iframe authorization",()=>{
  const url="http://127.0.0.1:39000/index.html?hh_chat_surface="+"a".repeat(64)+"&cap="+"b".repeat(64)
  for(const id of ["codex-gateway","antigravity"])expect(extensionChatChildUrl(id,url)).toBe(url)
  expect(extensionChatChildUrl("browser",url)).toBeUndefined()
  for(const value of [url+"&extra=1",url+"#fragment",url.replace("127.0.0.1","localhost"),
    url.replace("39000","65536"),url.replace("index.html","chat-container.html"),
    url.replace("a".repeat(64),"a".repeat(63)),url.replace("http:","https:"),
    url.replace("&cap=","&hh_chat_surface=")])
    expect(extensionChatChildUrl("codex-gateway",value)).toBeUndefined()
})
