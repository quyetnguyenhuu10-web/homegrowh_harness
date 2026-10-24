import { clipboard, type WebContents } from "electron"
import { error, object } from "../src/protocol.js"

export async function verifyClipboardWindow(contents: WebContents) {
  await contents.executeJavaScript(`window.desktop.request({method:'send',input:{type:'send',id:crypto.randomUUID(),
    text:'Clipboard fixture',conversationId:document.querySelector('.hh-chat-container').dataset.conversationId,
    items:{model_id:'missing-clipboard-fixture',access:'none'}}})`)
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await contents.executeJavaScript("!!document.querySelector('.error-banner .notice-details pre')")) break
    await new Promise<void>(done => setTimeout(done, 40))
  }
  const raw: unknown = await contents.executeJavaScript("document.querySelector('.error-banner .notice-details pre')?.textContent")
  if (typeof raw !== "string") throw error("clipboard_smoke", "Fixture error banner was not displayed")
  await contents.executeJavaScript("document.querySelector('.error-banner button[title=\"Copy raw\"]').click()", true)
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await contents.executeJavaScript("document.querySelector('.error-banner')?.innerText.includes('Đã sao chép')")) {
      if (clipboard.readText() !== raw) throw error("clipboard_smoke", "Copied error text differs from banner raw error")
      const parsed: unknown = JSON.parse(raw)
      if (!object(parsed) || !Array.isArray(parsed.causes) || !Array.isArray(parsed.data)) throw error("clipboard_smoke", "Error tree was lost")
      return { clipboard: true, originalErrorPreserved: true }
    }
    await new Promise<void>(done => setTimeout(done, 40))
  }
  throw error("clipboard_smoke", "Copy button did not report success")
}

/** Real DOM + composer + Hub + native Session test. The server is loopback only. */
export async function verifyStreamingWindow(contents: WebContents, control: string) {
  const url = new URL(control)
  if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") throw error("smoke", "Fixture control must be loopback HTTP")
  const until = async (expression: string) => {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (await contents.executeJavaScript(expression)) return
      await new Promise<void>(done => setTimeout(done, 40))
    }
    const state: unknown = await contents.executeJavaScript("(() => { const n=document.querySelector('.chat-transcript'); return {body:document.body.innerText.slice(-400), scrollTop:n?.scrollTop,scrollHeight:n?.scrollHeight,clientHeight:n?.clientHeight,events:window.__desktopStreamEvents}})()")
    throw error("smoke", "Streaming UI assertion timed out", [{ expression, state }])
  }
  await contents.executeJavaScript(`window.__desktopStreamEvents=[];window.desktop.subscribe(event=>{
    if(event.type==='render'){
      const visit=change=>{if(change.type==='batch')change.mutations.forEach(visit);
        else if(change.type==='append'||change.type==='prepend')change.items.forEach(row=>window.__desktopStreamEvents.push({type:row.type,id:row.id,content:row.content?.slice(0,40)}));
        else if(change.type==='update')window.__desktopStreamEvents.push({type:change.item.type,id:change.item.id,content:change.item.content?.slice(0,40)});};visit(event.change);
    }else if(event.type==='error')window.__desktopStreamEvents.push(event);
  });document.querySelector('textarea').focus()`)
  await contents.insertText("Desktop streaming fixture")
  await until("!document.querySelector('[aria-label=\"Send message\"]').disabled")
  await contents.executeJavaScript("document.querySelector('[aria-label=\"Send message\"]').click()")
  await until("!!document.querySelector('.transcript-row--user')")
  await contents.executeJavaScript("window.__desktopTestUser = document.querySelector('.transcript-row--user')")
  await until("document.querySelector('.chat-thinking__content')?.innerText.includes('THINKING_STAGE')")
  const scoped: unknown = await contents.executeJavaScript(`(() => {
    const row=document.querySelector('.transcript-row--thinking'), body=document.querySelector('.chat-thinking__content');
    window.__desktopTestThinking=row;return !row.style.minHeight && !!body.style.minHeight && !document.querySelector('.transcript-inner').style.minHeight;
  })()`)
  if (scoped !== true) throw error("smoke", "Monotonic height escaped the live thinking body")
  await contents.executeJavaScript("document.querySelector('.chat-thinking__summary').click()")
  await until("!document.querySelector('.chat-thinking__content') && document.querySelector('.transcript-row--thinking').getBoundingClientRect().height < 80")
  await contents.executeJavaScript("document.querySelector('.chat-thinking__summary').click()")
  await until("!!document.querySelector('.chat-thinking__content')")
  const reply = await fetch(new URL("/reply", url))
  if (!reply.ok) throw error("smoke", "Fixture did not accept thinking completion")
  await until("document.querySelector('.transcript-row--reply')?.innerText.includes('FIRST_STAGE')")
  await until("!!document.querySelector('.left-panel__activity-spinner')")
  await contents.executeJavaScript(`
    window.__desktopTestReply = document.querySelector('.transcript-row--reply');
    window.__desktopTestReplyId = window.__desktopTestReply.dataset.rowId;
  `)
  await until("(() => {const n=document.querySelector('.chat-transcript');return n.scrollHeight>n.clientHeight+300 && n.scrollHeight-n.clientHeight-n.scrollTop<=2})()")
  await contents.executeJavaScript(`
    {const node=document.querySelector('.chat-transcript');node.scrollTop-=180;node.dispatchEvent(new Event('scroll'));
    window.__desktopTestScroll=node.scrollTop;}
  `)
  const second = await fetch(new URL("/next", url))
  if (!second.ok) throw error("smoke", "Fixture did not accept next fragment")
  await until("document.querySelector('.transcript-row--reply')?.innerText.includes('SECOND_STAGE')")
  await new Promise<void>(done => setTimeout(done, 100))
  const paused: unknown = await contents.executeJavaScript("Math.abs(document.querySelector('.chat-transcript').scrollTop-window.__desktopTestScroll)<=2")
  if (paused !== true) throw error("smoke", "Streaming stole the user's scroll position", [await contents.executeJavaScript("(()=>{const n=document.querySelector('.chat-transcript');return{expected:window.__desktopTestScroll,actual:n.scrollTop}})()")])
  await contents.executeJavaScript("{const n=document.querySelector('.chat-transcript');n.scrollTop=n.scrollHeight;n.dispatchEvent(new Event('scroll'))}")
  const finish = await fetch(new URL("/finish", url))
  if (!finish.ok) throw error("smoke", "Fixture did not accept finish")
  await until("document.querySelector('.transcript-row--reply')?.innerText.includes('FINAL_STAGE') && !document.querySelector('.left-panel__activity-spinner')")
  await new Promise<void>(done => setTimeout(done, 500))
  const result: unknown = await contents.executeJavaScript(`(() => {
    const n=document.querySelector('.chat-transcript'), u=document.querySelector('.transcript-row--user'), r=document.querySelector('.transcript-row--reply');
    return {userStable:u===window.__desktopTestUser, replyStable:r===window.__desktopTestReply,
      thinkingStable:document.querySelector('.transcript-row--thinking')===window.__desktopTestThinking,
      idStable:r.dataset.rowId===window.__desktopTestReplyId, userCount:document.querySelectorAll('.transcript-row--user').length,
      replyCount:document.querySelectorAll('.transcript-row--reply').length, atBottom:n.scrollHeight-n.clientHeight-n.scrollTop<=2,
      userId:u.dataset.rowId, replyId:r.dataset.rowId};})()`)
  if (!object(result) || result.userStable !== true || result.replyStable !== true || result.thinkingStable !== true || result.idStable !== true
    || result.atBottom !== true || result.userCount !== 1 || result.replyCount !== 1)
    throw error("smoke", "Rows were replaced or streaming scroll failed", [result])
  return result
}
