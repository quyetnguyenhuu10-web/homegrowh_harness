import { Component, useEffect, useState, type ReactNode } from "react"
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { selectionCore } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { setThinkingVisible } from '../../../../package/chat-ui-react/src/presentation/personalization/appearance.shared_leaf.js'
import { createDesktopUiState } from '../../../../package/chat-workspace/src/ui/state.public.js'
import { error, isRenderItem } from '@hh/desktop-protocol'
import { createIndexedHistoryPaging } from '../../../../package/chat-workspace-web/src/backend/paging.js'
import { createTimelineWindow } from '@hh/conversation-timeline/viewport'
import { ChatContainer } from '../support/composed_chat_container.js'
import type { ChatRenderItem, ChatPageRequest } from '../../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js'
import { scrollFixtures } from '../../demo/scroll-fixtures.js'

/** Full renderer -> production history pager -> receipt -> measured DOM loop.
 * The driver sends real Chromium wheel input; it never edits scrollTop or
 * calls requestPage to advance a history cursor. */
let root: Root | undefined
let dispose = () => {}
const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
async function mount(mode: 'mixed' | 'tool-runs' | 'tools-only', delay: number, count = 1200, supplied?: readonly ChatRenderItem[], thinking = true) {
  setThinkingVisible(thinking)
  dispose(); root?.unmount()
  let alive = true, expected: 'older' | 'newer' = 'older', pending = 0
  const errors: string[] = []
  const trace: object[] = []
  const history: ChatRenderItem[] = supplied ? [...supplied] : mode === 'mixed' ? scrollFixtures.slice(0,count) : Array.from({length:count}, (_,i) =>
    mode === 'tools-only' || i % 240 < 180 ? {id:'run-'+i,type:'tool',name:'read',payload:{filePath:'history/row-'+i+'.ts',output:'file '+i,success:true}}
      : {id:'run-'+i,type:'reply',content:'Message '+i+'\n\n'+('Retained historical paragraph. '.repeat(i%5===0?40:5))})
  const positions = new Map(history.map((row,i)=>[row.id,i]))
  const client=createDesktopUiState({error,isRenderItem})
  const view=client.open('history-a','history-view')
  const buffer=view.buffer
  // The standalone Web Chat Host owns this paging adapter. Its only cursor is
  // the public Timeline SDK; the removed Root Host no longer owns UI paging.
  const pager = createIndexedHistoryPaging(async () => ({rows:[],has_older:false,has_newer:true}),
    () => history, () => true, createTimelineWindow)
  let inputVersion=0, inputTravel=0, beforeInputTop=0, lastPointerY:number|null=null
  let delayedReflow=false, pointerId:number|null=null, induced=0
  const inducedPhases:string[]=[]
  let anchorAudit:{version:number;travel:number;candidates:{id:string;y:number}[]}|null=null
  const input=(event:Event)=>{
    beforeInputTop=document.querySelector<HTMLDivElement>('.chat-transcript')?.scrollTop??0
    if(event.type==='pointerdown'){lastPointerY=(event as PointerEvent).clientY;pointerId=(event as PointerEvent).pointerId}
    else if(event.type==='pointerup'||event.type==='pointercancel')pointerId=null
    else if(event.type==='pointermove'&&(event as PointerEvent).buttons){
      const y=(event as PointerEvent).clientY
      if(lastPointerY!==null&&Math.abs(y-lastPointerY)>0.01)inputVersion++
      lastPointerY=y
    }else if(event.type==='wheel')inputVersion++
  }
  document.addEventListener('pointerdown',input,true)
  document.addEventListener('pointermove',input,true)
  document.addEventListener('wheel',input,true)
  document.addEventListener('pointerup',input,true)
  document.addEventListener('pointercancel',input,true)
  const inputDone=()=>{ inputTravel+=(document.querySelector<HTMLDivElement>('.chat-transcript')?.scrollTop??beforeInputTop)-beforeInputTop }
  document.addEventListener('pointermove',inputDone)
  document.addEventListener('wheel',inputDone)
  const snapshot = () => {
      const node=document.querySelector<HTMLDivElement>('.chat-transcript'),box=node?.getBoundingClientRect()
      const candidates=Array.from(node?.querySelectorAll<HTMLElement>('.transcript-row[data-row-id]:not(.tool-group)')??[]).flatMap(row=>{
        const rect=row.getBoundingClientRect(),pane=row.closest<HTMLElement>('.tool-group__scroll')?.getBoundingClientRect()
        const top=Math.max(box?.top??0,pane?.top??-Infinity),bottom=Math.min(box?.bottom??0,pane?.bottom??Infinity)
        return row.dataset.rowId&&rect.height>0&&rect.bottom>top+1&&rect.top<bottom-1?[{id:row.dataset.rowId,y:rect.top-(box?.top??0)}]:[]
      })
      return {version:inputVersion,travel:inputTravel,candidates}
  }
  class AnchorAuditBoundary extends Component<{version:number;children:ReactNode},Record<string,never>,ReturnType<typeof snapshot>|null>{
    getSnapshotBeforeUpdate(previous:Readonly<{version:number;children:ReactNode}>){return previous.version!==this.props.version?snapshot():null}
    componentDidUpdate(_previous:unknown,_state:unknown,value:ReturnType<typeof snapshot>|null){
      if(!value)return
      anchorAudit=value

    }
    render(){return this.props.children}
  }
  const apply = (change: Awaited<ReturnType<typeof pager.page>>) => {
    if(change.type !== 'batch')throw Error('Expected batched history receipt')
    client.receive({type:'render',conversationId:view.owner,viewId:view.viewId,change:JSON.parse(JSON.stringify(change))})
  }
  apply(await pager.open())
  const viewport = () => document.querySelector<HTMLDivElement>('.chat-transcript')!
  const state = () => {
    const node = viewport(), region=document.querySelector<HTMLElement>('.chat-transcript-region')!
    const rows=buffer.snapshot()
    const bounds=node?.getBoundingClientRect()
    const visible=Array.from(node?.querySelectorAll<HTMLElement>('.transcript-row[data-row-id]:not(.tool-group)')??[]).flatMap(row=>{
      const rect=row.getBoundingClientRect(),pane=row.closest<HTMLElement>('.tool-group__scroll')?.getBoundingClientRect()
      const top=Math.max(bounds?.top??0,pane?.top??-Infinity),bottom=Math.min(bounds?.bottom??0,pane?.bottom??Infinity)
      const index=positions.get(row.dataset.rowId)
      return index!==undefined&&rect.height>0&&rect.bottom>top+1&&rect.top<bottom-1?[index]:[]
    })
    const innerScroll=Array.from(node?.querySelectorAll<HTMLElement>('.tool-group__scroll')??[],pane=>({top:pane.scrollTop,maximum:pane.scrollHeight-pane.clientHeight}))
    let retainedAnchor:{id:string;before:number;after:number;error:number}|null=null
    if(anchorAudit&&region?.dataset.pagePhase==='committed'){
      const mounted=new Map(Array.from(node.querySelectorAll<HTMLElement>('.transcript-row[data-row-id]:not(.tool-group)'),row=>[row.dataset.rowId,row]))
      for(const candidate of anchorAudit.candidates){const row=mounted.get(candidate.id);if(row){const after=row.getBoundingClientRect().top-(bounds?.top??0);retainedAnchor={id:candidate.id,before:candidate.y,after,error:after-candidate.y+(inputTravel-anchorAudit.travel)};break}}
    }
    const staged=document.querySelector<HTMLDivElement>('.chat-transcript--staged')
    const rulers=staged&&node?Array.from(node.querySelectorAll<HTMLElement>('.transcript-inner > .transcript-row[data-row-id]')).flatMap(row=>{
      const rect=row.getBoundingClientRect(), top=rect.top-(bounds?.top??0), bottom=rect.bottom-(bounds?.top??0)
      if(bottom<=0||top>=node.clientHeight)return []
      const next=Array.from(staged.querySelectorAll<HTMLElement>('.transcript-inner > .transcript-row[data-row-id]')).find(r=>r.dataset.rowId===row.dataset.rowId)
      const nextRect=next?.getBoundingClientRect(), nextTop=staged.getBoundingClientRect().top
      return [{id:row.dataset.rowId,top,bottom,nextTop:nextRect&&nextRect.top-nextTop,nextBottom:nextRect&&nextRect.bottom-nextTop,padding:getComputedStyle(row).paddingBottom,nextPadding:next&&getComputedStyle(next).paddingBottom}]
    }):undefined
    return {rulers,retainedAnchor,induced,inducedPhases,innerScroll,visibleFirst:visible[0],visibleLast:visible.at(-1),first:positions.get(rows[0]?.id),last:positions.get(rows.at(-1)?.id),count:rows.length,
      top:node?.scrollTop,maximum:node?node.scrollHeight-node.clientHeight:0,phase:region?.dataset.pagePhase,
      pending,requests:trace.length,errors:[...errors],trace:trace.slice(-16)}
  }
  const requestBuffer = {push(request: ChatPageRequest) {
    const before=state()
    trace.push({request: {...request},expected,first:before.first,last:before.last,top:before.top,maximum:before.maximum})
    if(request.direction!==expected)errors.push('Opposite request: '+JSON.stringify(trace.at(-1)))
    if(++pending!==1)errors.push('Concurrent history requests')
    void (async()=>{
      try{
        if(delay)await new Promise(done=>setTimeout(done,delay))
        if(!alive)return
        const result=await pager.page(request)
        if(alive){
          if(delayedReflow)await new Promise<void>(done=>requestAnimationFrame(()=>{flushSync(()=>apply(result));done()}))
          else apply(result)
        }
      }catch(error){errors.push(String(error))}finally{pending--}
    })()
  }}
  function AuditedView(){
    const [version,setVersion]=useState(0)
    useEffect(()=>buffer.subscribe(change=>{if(change.type==='batch'&&change.response)setVersion(value=>value+1)}),[])
    return <AnchorAuditBoundary version={version}><ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={{push(){}}} requestBuffer={requestBuffer} scrollMode="tui" streamAnimation="flowtoken-fade" transcriptLoading={false}/></AnchorAuditBoundary>
  }
  root=createRoot(document.getElementById('root')!)
  flushSync(()=>root!.render(<AuditedView/>))
  await paint()
  dispose=()=>{alive=false;document.removeEventListener('pointerdown',input,true);document.removeEventListener('pointermove',input,true);document.removeEventListener('wheel',input,true);document.removeEventListener('pointermove',inputDone);document.removeEventListener('wheel',inputDone);document.removeEventListener('pointerup',input,true);document.removeEventListener('pointercancel',input,true)}
  const point = () => {
    const node=viewport(),rect=node.getBoundingClientRect()
    // Tool groups are independently scrollable. At a transcript endpoint,
    // move the real pointer into its visible unfinished group, rather than
    // sending wheels over unrelated text outside that group's hit area.
    const atEdge=expected==='older'?node.scrollTop<=2:node.scrollHeight-node.clientHeight-node.scrollTop<=2
    if(atEdge){
      const panes=Array.from(node.querySelectorAll<HTMLElement>('.tool-group__scroll:not([hidden])'))
      if(expected==='newer')panes.reverse()
      for(const pane of panes){
        const box=pane.getBoundingClientRect(),top=Math.max(rect.top,box.top),bottom=Math.min(rect.bottom,box.bottom)
        const canMove=expected==='older'?pane.scrollTop>2:pane.scrollHeight-pane.clientHeight-pane.scrollTop>2
        if(canMove&&bottom-top>20)return{x:Math.round(box.left+Math.min(260,box.width/2)),y:Math.round((top+bottom)/2)}
      }
    }
    return {x:Math.round(rect.left+Math.min(260,rect.width/2)),y:Math.round(rect.top+Math.min(110,rect.height/2))}
  }
  const scrollbar = () => {
    const node=viewport(),box=node.getBoundingClientRect(),height=node.clientHeight
    const thumb=Math.max(18,height*height/node.scrollHeight)
    const top=(height-thumb)*(node.scrollTop/Math.max(1,node.scrollHeight-height))
    return {x:box.right-3,y:box.top+top+thumb/2,top:box.top+2,bottom:box.top+height-2,height,thumb}
  }
  const reflowDuringDrag = () => {
    const row=document.querySelector<HTMLElement>('.transcript-inner > .transcript-row[data-row-id]')
    const surface=document.querySelector<HTMLElement>('.chat-transcript-scrollbar')
    if(!row||!surface||pointerId===null||lastPointerY===null)return false
    // A late descendant layout and reader input in the same task, before the
    // height observer publishes its new cache. Do not change scrollTop here.
    row.style.paddingBottom=(parseFloat(getComputedStyle(row).paddingBottom)+120)+'px'
    induced++;inducedPhases.push(document.querySelector<HTMLElement>('.chat-transcript-region')?.dataset.pagePhase??'none')
    surface.dispatchEvent(new PointerEvent('pointermove',{
      bubbles:true,cancelable:true,pointerId,pointerType:'mouse',buttons:1,
      clientY:lastPointerY+(expected==='older'?-1:1),
    }))
    return true
  }
  return {state,point,scrollbar,reflowDuringDrag,clearAnchorAudit(){anchorAudit=null},enableDelayedReflow(){delayedReflow=true},setDirection(direction:'older'|'newer'){expected=direction},trace:()=>trace}
}
const api = {mount}
Object.assign(window,{historyTraversal:api})
