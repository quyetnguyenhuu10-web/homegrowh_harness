import type { WebContents } from "electron"
import { error, object } from "../src/protocol.js"

export async function verifyMcpWindow(contents: WebContents) {
  const until = async (expression: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await contents.executeJavaScript(expression)) return
      await new Promise<void>(done => setTimeout(done, 40))
    }
    const body: unknown = await contents.executeJavaScript("document.body.innerText.slice(-1800)")
    throw error("mcp_smoke", "MCP UI assertion timed out", [{ expression, body }])
  }
  await contents.executeJavaScript(`
    window.__mcpChat=document.querySelector('.hh-chat-container');window.__mcpErrors=[];
    window.desktop.subscribe(event=>{if(event.type==='error')window.__mcpErrors.push(event.error)});
    if(location.protocol!=="hh-desktop:"||document.getElementById("hh-production-web-controls"))throw Error("MCP test is not running the actual Desktop entry");
    document.querySelector("button.hh-app-rail__mcp").click();
  `)
  await until("!!document.querySelector('.hh-mcp-workspace__add')")
  const routing: unknown = await contents.executeJavaScript(`(()=>{
    const rail=document.querySelector("#root .hh-app-rail"),button=rail.querySelector("button.hh-app-rail__mcp"),workspace=document.querySelector(".hh-application-view");
    const rect=button.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
    return {active:button.getAttribute("aria-current"),hit:hit?.closest("button")===button,
      aligned:Math.abs(workspace.getBoundingClientRect().left-rail.getBoundingClientRect().right)<1,
      chatPreserved:!!document.querySelector(".hh-chat-pane[inert] .hh-chat-container"),
      duplicate:!![...document.querySelectorAll(".left-panel button")].find(node=>node.textContent.trim().endsWith("MCP"))};
  })()` )
  if (!object(routing) || routing.active !== "page" || routing.hit !== true || routing.aligned !== true || routing.chatPreserved !== true || routing.duplicate !== false)
    throw error("mcp_smoke", "Existing application rail did not route to MCP", [routing])
  await contents.executeJavaScript("document.querySelector('.hh-mcp-workspace__add').click()")
  await until("!!document.querySelector('[placeholder=\"Tên máy chủ MCP\"]')")
  await contents.executeJavaScript(`(()=>{
    const set=(selector,value)=>{const input=document.querySelector(selector);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}))};
    set('[placeholder="Tên máy chủ MCP"]','MCP smoke');set('input[type="url"]','http://127.0.0.1:1/mcp');
  })()`)
  await until("!document.querySelector('.hh-panel-mcp button[type=\"submit\"]').disabled")
  await contents.executeJavaScript("document.querySelector('.hh-panel-mcp button[type=\"submit\"]').click()")
  await until("document.querySelector('.hh-mcp-workspace__item')?.textContent.includes('Chưa kết nối')")
  const created: unknown = await contents.executeJavaScript("window.desktop.request({method:'mcp_list'})")
  if (!object(created) || created.error !== null || !object(created.value) || !Array.isArray(created.value.servers)
    || created.value.servers.length !== 1 || !object(created.value.servers[0]) || created.value.servers[0].connected !== false)
    throw error("mcp_smoke", "UI create did not persist disconnected", [created])
  await contents.executeJavaScript("document.querySelector('.hh-mcp-workspace__status-trigger').click()")
  await contents.executeJavaScript("document.querySelector('.hh-mcp-workspace__connection-menu button').click()")
  await until("window.__mcpErrors.length>0 && !!document.querySelector('[title=\"Copy raw\"]')")
  await contents.executeJavaScript("document.querySelector('button.hh-app-rail__home').click()")
  const final: unknown = await contents.executeJavaScript(`({sameChat:document.querySelector('.hh-chat-container')===window.__mcpChat,
    chatVisible:!document.querySelector('.hh-chat-pane').inert,
    rootError:window.__mcpErrors[0],
    mcpUnmounted:!document.querySelector('.hh-mcp-workspace')})`)
  if (!object(final) || final.sameChat !== true || final.chatVisible !== true || final.mcpUnmounted !== true
    || !object(final.rootError) || !Array.isArray(final.rootError.causes) || !final.rootError.causes.length)
    throw error("mcp_smoke", "MCP banner lost native error or chat DOM changed", [final])
  return { productionEntry: true, existingRail: true, railHitTarget: true, noDuplicateEntry: true, createdDisconnected: true, connectionErrorBanner: true, originalCauses: true, sameChat: true, mcpUnmounted: true }
}
