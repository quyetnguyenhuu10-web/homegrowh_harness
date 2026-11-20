import { scrollFixtures } from "../../demo/scroll-fixtures.js"
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { selectionCore, createChatRenderBuffer } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { ChatContainer } from '../support/composed_chat_container.js'
import type { ChatPageRequest } from '../../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js'

/** A ResizeObserver delivery between wheel input and the scroll notification
 * must not restore the previous wheel tick's resting anchor. */
export async function verifyPageSetup() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const rows = Array.from({length:32}, (_,i) => ({id:'setup-'+i,type:'reply' as const,content:'Historical paragraph. '.repeat(65)}))
  const buffer = createChatRenderBuffer(rows)
  const requests: ChatPageRequest[] = []
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{push(){}}} requestBuffer={{push:r=>{requests.push(r)}}} scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    const region = host.querySelector<HTMLElement>('.chat-transcript-region')!
    const wheel = (deltaY:number) => node.dispatchEvent(new WheelEvent('wheel',{deltaY,bubbles:true,cancelable:true}))
    wheel(-node.scrollHeight)
    await paint()
    if(requests.length!==1)throw Error('Fixture failed to request a page')
    const older = Array.from({length:18},(_,i)=>({id:'setup-before-'+i,type:'reply' as const,content:'Older historical paragraph. '.repeat(65)}))
    const retained=host.querySelector<HTMLElement>('[data-row-id="setup-0"]')!
    const retainedY=retained.getBoundingClientRect().top-node.getBoundingClientRect().top
    flushSync(()=>buffer.batch([{type:'prepend',items:older}],'older',{requestId:requests[0]!.requestId,hasMore:true,hasOlder:true,hasNewer:false}))
    if(region.dataset.pagePhase!=='received')throw Error('Page reported success before its layout setup frame')
    host.querySelector<HTMLElement>('[data-row-id="setup-before-0"]')!.style.paddingBottom='240px'
    await paint()
    if(Math.abs(retained.getBoundingClientRect().top-node.getBoundingClientRect().top-retainedY)>2)
      throw Error('Final page setup lost the reading anchor after descendant layout')
    if(region.dataset.pagePhase!=='committed')throw Error('Page did not finish setup')
    const bottomRow=host.querySelector<HTMLElement>('[data-row-id="setup-31"]')!
    // Layout can grow after a Markdown child commits but before observer
    // delivery. Browser bounds, not the previous viewport cache, own clamping.
    bottomRow.style.paddingBottom='900px'
    wheel(node.scrollHeight * 2)
    const physicalEnd=node.scrollHeight-node.clientHeight
    if(Math.abs(node.scrollTop-physicalEnd)>2)
      throw Error('Cached page range blocked the last rows: '+JSON.stringify({top:node.scrollTop,physicalEnd}))
    wheel(-900)
    await paint()
    let prior=node.scrollTop
    const distances:number[]=[]
    for(let i=0;i<12;i++) {
      wheel(-80)
      // Harmless reflow BELOW the reader. The viewport's observer must not
      // undo the wheel movement using a stale resting anchor.
      bottomRow.style.paddingBottom=(30+i*3)+'px'
      await paint()
      distances.push(prior-node.scrollTop)
      prior=node.scrollTop
    }
    if(distances.some(d=>Math.abs(d-80)>2))throw Error('Post-page wheel/reflow jolted or stopped: '+JSON.stringify(distances))
    // Traverse the complete mounted page, including the first row. Root wheel
    // input must never stop at a cached reading position near that row.
    for(let i=0;i<300&&node.scrollTop>2;i++){wheel(-120);await paint()}
    if(node.scrollTop>2)throw Error('Cannot scroll to physical start of loaded page: '+node.scrollTop)
    return {wheelDistances:distances,reachedPhysicalTop:true}
  }finally{root.unmount();host.remove()}
}

/** Traverse both physical ends after replacing a full 240-row mixed window,
 * including retained tools, Markdown and trimming in both directions. */
export async function verifyRichPageEdges() {
  const host=document.createElement('div')
  host.style.cssText='position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root=createRoot(host)
  const paint=()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))
  const buffer=createChatRenderBuffer(scrollFixtures.slice(240,480))
  const requests:ChatPageRequest[]=[]
  try {
    flushSync(()=>root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{push(){}}} requestBuffer={{push:r=>{requests.push(r)}}} scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node=host.querySelector<HTMLDivElement>('.chat-transcript')!
    const wheel=(deltaY:number)=>node.dispatchEvent(new WheelEvent('wheel',{deltaY,bubbles:true,cancelable:true}))
    const traverse=async(direction:number)=>{
      let ticks=0
      for(;ticks<350;ticks++){
        const remaining=direction<0?node.scrollTop:node.scrollHeight-node.clientHeight-node.scrollTop
        if(remaining<=2)break
        const before=node.scrollTop
        wheel(direction*600)
        await paint()
        if(Math.abs(node.scrollTop-before)<1)throw Error('Mixed page stopped before physical edge: '+JSON.stringify({direction,top:node.scrollTop,maximum:node.scrollHeight-node.clientHeight}))
      }
      if(ticks===350)throw Error('Mixed page did not reach edge')
      const mounted=[...node.querySelectorAll<HTMLElement>('.transcript-inner > .transcript-row[data-row-id]')]
      const row=direction<0?mounted[0]!:mounted.at(-1)!
      const box=row.getBoundingClientRect(),view=node.getBoundingClientRect()
      if(direction<0&&box.top<view.top-2||direction>0&&box.bottom>view.bottom+2)
        throw Error('First/last mounted row is still outside reachable bounds')
      return ticks
    }
    wheel(-node.scrollHeight)
    await paint()
    if(requests.length!==1)throw Error('Mixed fixture did not request older page')
    buffer.batch([{type:'prepend',items:scrollFixtures.slice(120,240)},{type:'trim_end',count:120}], 'older',
      {requestId:requests[0]!.requestId,hasMore:false,hasOlder:false,hasNewer:true})
    await paint()
    const olderTop=await traverse(-1),olderBottom=await traverse(1)
    if(requests.length!==2||requests[1]?.direction!=='newer')throw Error('Mixed fixture did not request newer page at the actual bottom')
    buffer.batch([{type:'trim_start',count:120},{type:'append',items:scrollFixtures.slice(360,480)}], 'newer',
      {requestId:requests[1]!.requestId,hasMore:false,hasOlder:false,hasNewer:false})
    await paint()
    const newerTop=await traverse(-1),newerBottom=await traverse(1)
    return{rows:240,olderTop,olderBottom,newerTop,newerBottom,bothWindowsReachBothEdges:true}
  }finally{if(host.firstChild)root.unmount();host.remove()}
}
