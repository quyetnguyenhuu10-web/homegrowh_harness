import type { WebContents } from "electron"
import { error, object } from "../src/protocol.js"

/** Native PTY -> shared Hub -> multi-worker inbox -> SQLite -> real UI. */
export async function verifyTerminalWindow(contents: WebContents, endpoint: string) {
  const control = new URL(endpoint)
  if (control.protocol !== "http:" || control.hostname !== "127.0.0.1") throw error("terminal_smoke", "Fixture control must be loopback HTTP")
  const until = async (expression: string) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await contents.executeJavaScript(expression)) return
      await new Promise<void>(done => setTimeout(done, 40))
    }
    const state: unknown = await contents.executeJavaScript(`({body:document.body.innerText.slice(-1600),
      terminal:window.__terminalRows?.at(-1),errors:window.__terminalErrors})`)
    throw error("terminal_smoke", "Native PTY stream assertion timed out", [{ expression, state }])
  }
  await contents.executeJavaScript(`
    window.__terminalRows=[];window.__terminalErrors=[];
    window.desktop.subscribe(event=>{
      if(event.type==='error')window.__terminalErrors.push(event.error);
      if(event.type!=='render')return;
      const row=item=>{if(item?.type==='tool'&&item.name==='TerminalRun') {
        const stream=item.payload.stream;
        window.__terminalRows.push({id:item.id,status:item.lifecycle?.status,
          native:item.payload.result,bytes:stream?.ansiBase64?atob(stream.ansiBase64):'',completed:stream?.completed});
      }};
      const apply=change=>{if(change.type==='batch')change.mutations.forEach(apply);
        else if(change.type==='append'||change.type==='prepend')change.items.forEach(row);
        else if(change.type==='update')row(change.item);};
      apply(event.change);
    });
    document.querySelector('textarea').focus();
  `)
  await contents.insertText("Desktop native terminal fixture")
  await until("!document.querySelector('[aria-label=\"Send message\"]').disabled")
  await contents.executeJavaScript("document.querySelector('[aria-label=\"Send message\"]').click()")
  await until("!!document.querySelector('.terminal-run-tool')")
  await contents.executeJavaScript("window.__terminalNode=document.querySelector('.terminal-run-tool');window.__terminalNode.querySelector('.tool-header').click()")
  await until("window.__terminalRows.some(row=>row.bytes.includes('PTY_FIRST_STAGE'))")
  await until("document.querySelector('.terminal-tool__viewport')?.textContent.includes('PTY_FIRST_STAGE')")
  const modelActive: unknown = await contents.executeJavaScript("!!document.querySelector('.left-panel__activity-spinner')")
  if (modelActive !== true) throw error("terminal_smoke", "PTY output did not arrive during the active Send")
  const finishModel = await fetch(new URL("/terminal-model-finish", control))
  if (!finishModel.ok) throw error("terminal_smoke", "Fixture did not finish the model stream")
  // The Send can end while the conversation-owned PTY continues running.
  await until("document.querySelector('.transcript-row--reply')?.textContent.includes('TERMINAL_SESSION_DONE') && !document.querySelector('.left-panel__activity-spinner')")
  const next = await fetch(new URL("/terminal-next", control))
  if (!next.ok) throw error("terminal_smoke", "Fixture did not release the PTY")
  await until("window.__terminalRows.some(row=>row.bytes.includes('PTY_SECOND_STAGE'))")
  await until("window.__terminalRows.at(-1)?.completed===true && window.__terminalRows.at(-1)?.status==='completed'")
  await until("document.querySelector('.terminal-tool__viewport')?.textContent.includes('PTY_SECOND_STAGE')")
  const result: unknown = await contents.executeJavaScript(`(()=>{
    const rows=window.__terminalRows,final=rows.at(-1);
    return {streamedBeforeFinish:rows.some(row=>row.bytes.includes('PTY_FIRST_STAGE')&&row.status==='running'&&!row.completed),
      streamedAfterSend:final.bytes.includes('PTY_SECOND_STAGE'),stableRow:rows.every(row=>row.id===final.id),
      sameDom:document.querySelector('.terminal-run-tool')===window.__terminalNode,
      outputVisible:document.querySelector('.terminal-tool__viewport')?.textContent.includes('PTY_SECOND_STAGE'),
      completed:final.completed,terminalId:final.native?.terminalId,commandId:final.native?.commandId,
      errors:window.__terminalErrors};})()`)
  if (!object(result) || result.streamedBeforeFinish !== true || result.streamedAfterSend !== true
    || result.stableRow !== true || result.sameDom !== true || result.outputVisible !== true || result.completed !== true
    || !Array.isArray(result.errors) || result.errors.length) throw error("terminal_smoke", "Native terminal stream failed", [result])
  return result
}
