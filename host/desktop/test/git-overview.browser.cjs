/* Git React selection/repository async regression in a DOM emulator.
 * Actual Git totals/scopes are also covered by plugins/github/tests/changes.test.ts. */
const assert = require('node:assert/strict')
const { build } = require('esbuild')
const { Window } = require('happy-dom')
const { resolve } = require('node:path')
const root = resolve(__dirname, '../../..')
async function run() {
  // Only the expensive diff/tree rendering leaves are stubs. GitPanel,
  // GitHubChanges, API client, ref/scope controls and effects are production.
  const result = await build({ stdin: { contents: `
    import React from 'react';import {createRoot} from 'react-dom/client';import{flushSync}from'react-dom';window.flushSync=flushSync;
    import {GitPanel} from './plugins/github/src/panel/panel_view.public.tsx';
    import {GitHubChanges} from './plugins/github/src/review.public.tsx';
    import {createActiveRepositoryBuffer} from './host/renderer/src/active_repository_buffer.owner.ts';
    window.mountGit=()=>{const root=createRoot(document.getElementById('react'));
      flushSync(()=>root.render(React.createElement(GitPanel,{setLayoutMode(){},loadChanges:async()=>GitHubChanges,publishOverview:value=>window.summaries.push(value)})));
      return ()=>root.unmount()};
    window.createBuffer=createActiveRepositoryBuffer;`, resolveDir: root, sourcefile: 'git-overview-fixture.tsx', loader:'tsx' },
    bundle:true, write:false, format:'iife', platform:'browser',
    alias:{react:resolve(root,'plugins/github/node_modules/react'), 'react-dom':resolve(root,'plugins/github/node_modules/react-dom')},
    loader:{'.css':'empty'}, jsx:'automatic', plugins:[{
      name:'rendering-leaves', setup(build){
        build.onResolve({filter:/\/diff\/diff\.public\.js$/},()=>({path:'diff',namespace:'stub'}))
        build.onResolve({filter:/\/explorer\/tree\.public\.js$/},()=>({path:'tree',namespace:'stub'}))
        build.onLoad({filter:/.*/,namespace:'stub'},args=>({contents:args.path==='diff'?'export const FileDiffView=()=>null':'export const RepositoryTree=()=>null',loader:'js'}))
      }
    }] })
  const window = new Window({url:'http://127.0.0.1:8000',settings:{enableJavaScriptEvaluation:true}})
  try {
    window.console=console;
    window.document.write('<div id="hh-panel-shell"><div id="hh-panel-heading"></div><div id="hh-panel-summary"></div><div id="hh-panel-diff"></div><div id="hh-panel-tree"></div><div id="hh-panel-fallback"></div><div id="hh-panel-overlay"></div><div id="react"></div></div>')
    window.eval(result.outputFiles[0].text)
    const buffer=window.createBuffer()
    let listeners=0,unregisters=0,hostOwnsView=true
    window.hostViewRegistry={registerBuffer(id,receive){
      assert.equal(hostOwnsView,true,'Extension does not own a mounted view')
      listeners++;const stop=buffer.register(id,receive);return()=>{unregisters++;stop()}}}
    let repository='a',generation=0,rev=0,fail=false
    const pending=[]
    const requests=[]
    window.summaries=[]
    const response=value=>new window.Response(JSON.stringify({value,error:null}),{status:200})
    window.fetch=async (_url,options)=>{
      const {operation,args}=JSON.parse(options.body);requests.push({operation,args,repository})
      if(fail) throw Error('backend disconnected')
      if(operation==='set_repository'){repository=args.repositoryPath;generation++;return response({updated:true})}
      if(operation==='repository_status')return response({root:{path:repository,name:repository},git:repository!=='non-git'})
      if(operation==='root')return response({path:repository,name:repository})
      if(operation==='comparison_refs')return response({branch:'feature-'+repository,refs:['main','other'],defaultRef:'main'})
      if(operation==='commits')return response([{hash:'abc123456789',subject:'Commit',date:'today'}])
      if(operation==='revision')return response({revision:rev})
      if(operation==='changes')return new Promise(resolve=>pending.push({args,repository,generation,resolve}))
      throw Error('Unexpected '+operation)
    }
    const dispose=window.mountGit()
    assert.equal(listeners,1,'Git must register during first React commit before mount returns')
    hostOwnsView=false
    buffer.replaceCatalog([{id:'chat-a',repositoryPath:'a'},{id:'chat-b',repositoryPath:'b'}]);buffer.select('chat-a')
    const until=async(fn,label)=>{for(let n=0;n<500;n++){if(fn())return;await new Promise(done=>setTimeout(done,10))}throw Error(label+'\n'+JSON.stringify({pending:pending.map(p=>({args:p.args,repo:p.repository})),summaries:window.summaries}))}
    const summary=()=>window.summaries.at(-1)
    const resolveChange=(request,add,del=1)=>request.resolve(response({branch:'feature-'+request.repository,base:request.args.base??null,scope:request.args.scope,files:[],additions:add,deletions:del,countsReady:true}))
    const next=async()=>{await until(()=>pending.length,'missing diff request');return pending.shift()}
    resolveChange(await next(),10,3);await until(()=>summary()?.additions===10,'initial summary')
    const clickText=text=>{const b=[...window.document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);assert.ok(b,'missing '+text);window.flushSync(()=>b.click())}
    const scopeMenu=()=>window.flushSync(()=>window.document.querySelector('.github-review-toolbar .github-review-pill').click())
    scopeMenu();clickText('Staged');const staged=await next()
    // The current review deliberately retains the last confirmed Overview while refreshing.
    assert.equal(summary().state,'ready');assert.equal(summary().additions,10);assert.equal(staged.args.scope,'staged')
    scopeMenu();clickText('Unstaged');const unstaged=await next();assert.equal(unstaged.args.scope,'unstaged')
    resolveChange(unstaged,7,2);await until(()=>summary()?.additions===7,'new scope')
    resolveChange(staged,999);await new Promise(done=>setTimeout(done,30));assert.equal(summary().additions,7,'late selected scope overwrote current')
    window.flushSync(()=>window.document.querySelector('.github-review-base-pill').click());clickText('other');const other=await next()
    assert.deepEqual(other.args,{scope:'branch',base:'other'});resolveChange(other,22,4)
    await until(()=>summary()?.additions===22,'branch summary')
    scopeMenu();clickText('Branch');const refresh=await next();resolveChange(refresh,23,5)
    await until(()=>summary()?.additions===23,'same selection refresh')
    scopeMenu();clickText('Committed');await until(()=>window.document.querySelector('.github-review-commit-item'),'commit listing')
    window.document.querySelector('.github-review-commit-item').click();const commit=await next()
    assert.equal(commit.args.commit,'abc123456789');assert.equal(commit.args.scope,'committed')
    resolveChange(commit,4,2);await until(()=>summary()?.additions===4,'selected commit summary')
    scopeMenu();clickText('Branch');resolveChange(await next(),24,6);await until(()=>summary()?.additions===24,'back to branch')
    rev++;const watched=await next();resolveChange(watched,25,7);await until(()=>summary()?.additions===25,'watcher refresh')
    scopeMenu();clickText('Staged');const staleRepo=await next()
    buffer.select('chat-b');assert.equal(summary().state,'loading','repository did not synchronously clear')
    resolveChange(await next(),50,8);await until(()=>summary()?.additions===50,'second Git repo')
    resolveChange(staleRepo,888);await new Promise(done=>setTimeout(done,50));assert.equal(summary().additions,50,'late repo diff overwrote new repo')
    const before=requests.filter(r=>r.operation==='set_repository').length
    buffer.publish({conversationId:'chat-b2',repositoryPath:'b'});await new Promise(done=>setTimeout(done,20))
    assert.equal(requests.filter(r=>r.operation==='set_repository').length,before,'same repo conversation forced switch')
    buffer.publish({conversationId:'chat-non',repositoryPath:'non-git'})
    await until(()=>summary()?.state==='unavailable','non-Git summary');assert.equal(summary().additions,undefined)
    assert.match(summary().message,/không được quản lý bằng Git/)
    buffer.publish({conversationId:'chat-a2',repositoryPath:'a'});resolveChange(await next(),60,9)
    await until(()=>summary()?.additions===60,'recovery from non-Git')
    // Rapid A -> B -> non-Git -> A; only current generation may publish ready.
    buffer.publish({conversationId:'rapid-b',repositoryPath:'b'})
    buffer.publish({conversationId:'rapid-n',repositoryPath:'non-git'})
    buffer.publish({conversationId:'rapid-a',repositoryPath:'a'})
    resolveChange(await next(),61,10);await until(()=>summary()?.additions===61,'rapid repository fence')
    buffer.clear();await until(()=>summary()?.state==='unavailable','cleared selection')
    assert.equal(summary().additions,undefined)
    buffer.selectDraft('a');await until(()=>summary()?.state==='loading','draft repository selection')
    resolveChange(await next(),61,10);await until(()=>summary()?.additions===61,'draft repository recovery')
    fail=true;await until(()=>summary()?.state==='error','disconnect did not invalidate summary')
    assert.equal(summary().additions,undefined)
    fail=false;rev++;resolveChange(await next(),62,11);await until(()=>summary()?.additions===62,'explicit refresh recovery')
    dispose();await new Promise(done=>setTimeout(done,20))
    assert.equal(listeners,1,'Overview added a repository/lifecycle registration');assert.equal(unregisters,1)
    hostOwnsView=true
    const closeImmediately=window.mountGit()
    assert.equal(listeners,2,'rapid Git reopen did not register before mount returned')
    hostOwnsView=false
    closeImmediately()
    assert.equal(unregisters,2,'rapid Git close leaked its Host subscription')
    await new Promise(done=>setTimeout(done,20))
    assert.equal(listeners,2,'stale Git effect registered after view ownership ended')
    console.log('PASS Git React scopes/branch/commit, actual display snapshot, explicit/watcher refresh, repository/non-Git recovery, stale results, disconnect and single buffer subscription (DOM emulator)')
  } finally { await window.happyDOM.abort() }
}
void run().catch(error=>{console.error(error);process.exitCode=1})
