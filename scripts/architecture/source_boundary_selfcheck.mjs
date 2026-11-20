import assert from 'node:assert/strict'
import path from 'node:path'
import {analyzeSourceModel} from './check_source_boundaries.mjs'
import {parseTypeScript} from './source_typescript.mjs'
import {cppLex,parseCpp,cppSymbolEdges} from './source_cpp.mjs'
import {exclusion} from './source_inventory.mjs'
let count=0
function audit(sources){
 const owner={id:'lib/probe',directory:'lib/probe',kind:'library',manifest:null,publicEntries:new Set()},files=new Map()
 for(const [name,text] of Object.entries(sources)){
  const file='lib/probe/src/'+name,ext=path.posix.extname(name),language=['.h','.hpp','.cpp'].includes(ext)?'cpp':'typescript'
  files.set(file,{file,absolute:path.resolve('.verify-audit/virtual-root',file),text,ext,language,unit:file.replace(/\.(?:cpp|hpp|h)$/, ''),owner,edges:[]})
 }
 const model={root:path.resolve('.verify-audit/virtual-root'),files,owners:new Map([['lib/probe',owner]]),aliases:new Map(),cmake:[],skipped:new Map(),caseNames:new Map([...files.keys()].map(f=>[f.toLowerCase(),f]))},diagnostics=[]
 analyzeSourceModel(model,(rule,file,line,message,data)=>diagnostics.push({rule,file,line,message,data}))
 return diagnostics
}
const noErrors=s=>{const d=audit(s);assert.deepEqual(d,[]);count++}
const fails=(s,rule)=>{const d=audit(s);assert.ok(d.some(item=>item.rule===rule),JSON.stringify(d,null,2));count++}
noErrors({'leaf.h':'void leaf();','leaf.cpp':'#include "leaf.h"\nvoid leaf(){}','run.public.cpp':'#include "leaf.h"\nvoid run(){leaf();}'})
noErrors({'a.ts':'export const a=()=>1','run.public.ts':'import {a} from "./a.js"; export const run=()=>a()'})
noErrors({'types.ts':'export type X={id:string}','a.ts':'import type {X} from "./types.js";export const a=(x:X)=>x.id'})
noErrors({'a.ts':'export const a=()=>1','run.public.ts':'import {a} from "./a.js";export const run=()=>a()','index.ts':'export {run} from "./run.public.js"'})
noErrors({'a.ts':'export const a=()=>1','run.public.ts':'import {check} from "./run.check.support_public.js";export const run=check','run.check.support_public.ts':'import {a} from "./a.js";export const check=a'})
fails({'a.ts':'import {b} from "./b.js";export const a=b','b.ts':'export const b=()=>1'},'SOURCE_ROLE_BOUNDARY')
noErrors({'worker.public.ts':'import { Database } from "bun:sqlite";export const open=(path)=>new Database(path)'})
fails({'worker.public.ts':'import { unknown } from "bun:unlisted";export const open=unknown'},'UNDECLARED_EXTERNAL_IMPORT')
fails({'run.public.ts':'import {other} from "./other.public.js";export const run=other','other.public.ts':'export const other=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'run.public.ts':'export const run=()=>1','run.a.support_public.ts':'import {other} from "./other.public.js";export const a=other','other.public.ts':'export const other=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'run.public.ts':'export const run=()=>1','run.a.support_public.ts':'import {b} from "./run.b.support_public.js";export const a=b','run.b.support_public.ts':'export const b=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'run.public.ts':'export const run=()=>1','other.public.ts':'import {check} from "./run.check.support_public.js";export const other=check','run.check.support_public.ts':'export const check=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'run.support_public.ts':'export const check=()=>1'},'SUPPORT_PUBLIC_OWNER')
fails({'run.a.support_public.ts':'export const check=()=>1'},'SUPPORT_PUBLIC_OWNER')
fails({'helper.shared_leaf.ts':'import {b} from "./other.shared_leaf.js";export const helper=b','other.shared_leaf.ts':'export const b=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'a.ts':'import type {X} from "./run.public.js";export const a=(x:X)=>x','run.public.ts':'export type X=string;export const run=()=>1'},'SOURCE_ROLE_BOUNDARY')
fails({'a.ts':'import {b} from "./index.js";export const a=b','b.ts':'export const b=()=>1','index.ts':'export {b} from "./b.js"'},'INDIRECT_SOURCE_BOUNDARY')
fails({'a.ts':'export const a=()=>import("./"+getName())'},'TS_DYNAMIC_DEPENDENCY')
// The one accepted runtime plugin-manifest import must not turn into a broad
// exemption for computed imports, even within the same Registry source file.
const registryFile='package/plugin/src/loader/registry.ts'
const manifestImport='const module: unknown = await import(pathToFileURL(entryPath).href);'
function manifestImportProbe(file,text){
 const source={file,ext:'.ts',text,language:'typescript'},diagnostics=[]
 parseTypeScript(source,(rule,diagnosticFile,line,message,data)=>diagnostics.push({rule,file:diagnosticFile,line,message,data}))
 return {diagnostics,approved:source.approvedExceptions??[]}
}
const approvedSource=`async function loadPlugin() { ${manifestImport} return module; }`
{
 const result=manifestImportProbe(registryFile,approvedSource)
 assert.deepEqual(result.diagnostics,[])
 assert.equal(result.approved.length,1)
 assert.equal(result.approved[0].rule,'TS_DYNAMIC_DEPENDENCY')
 count++
}
for(const [file,source] of [
 ['package/plugin/src/other.ts',approvedSource],
 [registryFile,approvedSource.replace('loadPlugin','loadOtherPlugin')],
 [registryFile,approvedSource.replace('entryPath','unapprovedPath')],
 [registryFile,'async function loadPlugin() { { '+manifestImport+' } { '+manifestImport+' } }'],
 [registryFile,approvedSource.replace('return module;','return await import(anotherPath);')],
]){
 const result=manifestImportProbe(file,source)
 assert.ok(result.diagnostics.some(d=>d.rule==='TS_DYNAMIC_DEPENDENCY'),JSON.stringify({file,source,result}))
 count++
}
fails({'a.ts':'import type {X} from "./missing.js";export type A=X'},'UNRESOLVED_SOURCE_REFERENCE')
fails({'a.ts':'import {b} from "../test/b.js";export const a=b'},'SOURCE_DEPENDS_ON_EXCLUDED')
fails({'a.ts':'import {b} from "../dist/b.js";export const a=b'},'SOURCE_DEPENDS_ON_EXCLUDED')
fails({'a.ts':'import {b} from "./b.js";export const a=b','b.ts':'import {a} from "./a.js";export const b=()=>a'},'SOURCE_DEPENDENCY_CYCLE')
fails({'a.ts':'import {b} from "./B.js";export const a=b','b.ts':'export const b=()=>1'},'SOURCE_PATH_CASE_MISMATCH')
fails({'a.ts':'import {b} from "./b.js";export const a=b','b.ts':'export const b=()=>1','b.tsx':'export const b=()=>2'},'AMBIGUOUS_SOURCE_TARGET')
fails({'a.ts':'import {createRequire as maker} from "node:module";const local=maker(import.meta.url);export const x=local("./b.js")','b.ts':'export const b=()=>1'},'TS_OPAQUE_MODULE_LOADER')
fails({'a.ts':'const load=require;export const a=load("./b.js")','b.ts':'export const b=()=>1'},'TS_LOADER_ESCAPE')
fails({'a.h':'#include "b.h"\nvoid a();','a.cpp':'#include "a.h"\nvoid a(){b();}','b.h':'void b();','b.cpp':'#include "b.h"\nvoid b(){}'},'SOURCE_ROLE_BOUNDARY')
fails({'a.h':'void a();','a.cpp':'#include "a.h"\nnamespace n { void b(); } void a(){n::b();}','b.h':'namespace n {void b();}','b.cpp':'#include "b.h"\nnamespace n {void b(){}}'},'SOURCE_ROLE_BOUNDARY')
fails({'a.h':'void a();','a.cpp':'#include "a.h"\nnamespace n {void b();} void a(){auto fn=&n::b;fn();}','b.h':'namespace n {void b();}','b.cpp':'#include "b.h"\nnamespace n {void b(){}}'},'SOURCE_ROLE_BOUNDARY')
fails({'a.cpp':'#include PICK_HEADER\nvoid a(){}'},'CPP_COMPUTED_INCLUDE')
fails({'a.cpp':'#include "b.cpp"\nvoid a(){}','b.cpp':'void b(){}'},'CPP_INCLUDE_IMPLEMENTATION')
fails({'a.cpp':'void a(){}'},'CPP_OWN_HEADER_REQUIRED')
fails({'a.h':'void a();'},'CPP_HEADER_IMPLEMENTATION_PAIR')
fails({'a.h':'void a();','a.cpp':'void a(){}'},'CPP_MISSING_OWN_HEADER_INCLUDE')
const raw=cppLex('const char* s=R"tag(\n#include "fake.h"\n)tag";\n// #include "comment.h"\n#include \\\n"real.h"\n')
assert.ok(!raw.commentFree.includes('fake.h'));assert.ok(!raw.commentFree.includes('comment.h'));assert.match(raw.commentFree,/#include "real.h"/);count++
for(const p of ['lib/x/tests/a.cpp','lib/x/a.test.ts','formal_verification/.build/lean/include/stdio.h','package/x/dist/a.ts','node_modules/x/src/a.ts','vendor/x.h','.hh_tft_compile/sketch/HHCamera.ino.cpp']){assert.ok(exclusion(p));count++}
assert.equal(exclusion('package/x/src/generated_image_output.ts'),null);count++
assert.equal(exclusion('plugins/camera/firmware/HHCamera/camera_tft.cpp'),null);count++
noErrors({'a.h':'void a();','a.cpp':'#include "a.h"\n#include <cpr/cpr.h>\nvoid a(){}'})
noErrors({'a.h':'void a(int path);','a.cpp':'#include "a.h"\nvoid a(int path){(void)path;}','b.h':'void path();','b.cpp':'#include "b.h"\nvoid path(){}'})
noErrors({'a.h':'void a(int path);','a.cpp':'#include "a.h"\nvoid a(int path){(void)path;}','b.h':'struct X {int path;X();};','b.cpp':'#include "b.h"\nX::X():path(0){}'})
noErrors({'run.public.h':'namespace demo { struct Handle { friend int open(Handle&); int size() const; }; int open(Handle&); }','run.public.cpp':'#include "run.public.h"\nnamespace demo { int open(Handle&){return 1;} }'})
noErrors({'native_handle.shared_leaf.h':'// @shared-leaf-reason: One native resource owner is needed by independent platform leaves.\n// @shared-leaf-alternatives: Public orchestration cannot own this resource across leaf scopes.\nnamespace demo { struct NativeHandle { NativeHandle(int); ~NativeHandle(); }; }','native_handle.shared_leaf.cpp':'#include "native_handle.shared_leaf.h"\nnamespace demo { NativeHandle::NativeHandle(int) {} NativeHandle::~NativeHandle() {} }','run.public.cpp':'#include "native_handle.shared_leaf.h"\nvoid run() { demo::NativeHandle handle(1); }'})
fails({'run.public.h':'struct Holder { int value = hidden(); };','hidden.h':'int hidden();','hidden.cpp':'#include "hidden.h"\nint hidden(){return 1;}'},'SOURCE_ROLE_BOUNDARY')
fails({'a.cpp':'import hidden.module;'},'CPP_NAMED_MODULE_UNRESOLVED')
noErrors({'one.shared_leaf.ts':'// @shared-leaf-reason: One immutable structural primitive is consumed by independent leaf contracts.\n// @shared-leaf-alternatives: Evaluated merging boundaries and Public sequencing; no orchestration exists here.\nexport const one=1'})
fails({'one.shared_leaf.ts':'export const docs=`@shared-leaf-reason: A long forged marker in a string is not justification\n@shared-leaf-alternatives: A long forged marker in a string is still not a review comment`'},'SHARED_LEAF_REQUIRES_JUSTIFICATION')
noErrors({'value.ts':'export const example="@ts-ignore is text, not a pragma"'})
fails({'value.ts':'// @ts-ignore\nexport const example=1'},'SOURCE_SUPPRESSION')
fails({'value.ts':'export const thread=new Worker(dynamicWorkerPath)'},'TS_DYNAMIC_DEPENDENCY')
fails({'run.Public.ts':'export const run=()=>1'},'NON_CANONICAL_ROLE_NAME')
noErrors({'one.types.ts':'export type One=string','two.types.ts':'import type {One} from "./one.types.js";export type Two={one:One}','index.ts':'export type {Two} from "./two.types.js"'})
fails({'leaf.ts':'export const leaf=()=>1','index.ts':'export {leaf} from "./leaf.js"'},'SOURCE_ROLE_BOUNDARY')
fails({'run.public.ts':'export const run=()=>1;export type T=string','two.types.ts':'import type {T} from "./run.public.js";export type Two=T','index.ts':'export type {Two} from "./two.types.js"'},'SOURCE_ROLE_BOUNDARY')
// SDK identities are external only if no authored source, including a
// case-insensitive spelling, can own that include. Quoted missing headers
// remain unresolved rather than silently becoming an SDK dependency.
for(const [sdk,owned,implementation] of [
 ['wincred.h','wincred.h','wincred.cpp'],
 ['CLI/CLI.hpp','CLI/CLI.hpp','CLI/CLI.cpp'],
 ['Arduino.h','Arduino.h','Arduino.cpp'],
 ['SPI.h','SPI.h','SPI.cpp']
]){
 const source={'a.h':'void a();','a.cpp':'#include "a.h"\n#include <'+sdk+'>\nvoid a(){}'}
 noErrors(source)
 fails({...source,[owned]:'void sdk_owned();',[implementation]:'#include "'+path.posix.basename(owned)+'"\nvoid sdk_owned(){}'},'SOURCE_ROLE_BOUNDARY')
 fails({...source,'a.cpp':source['a.cpp'].replace('<'+sdk+'>','<'+sdk.toUpperCase()+'>'),[owned]:'void sdk_owned();',[implementation]:'#include "'+path.posix.basename(owned)+'"\nvoid sdk_owned(){}'},'SOURCE_PATH_CASE_MISMATCH')
 fails({'a.h':'void a();','a.cpp':'#include "a.h"\n#include "'+sdk+'"\nvoid a(){}'},'UNRESOLVED_SOURCE_REFERENCE')
}
fails({'a.h':'void a();','a.cpp':'#include "a.h"\n#include <CLI/UnknownPrivate.hpp>\nvoid a(){}'},'UNRESOLVED_SOURCE_REFERENCE')
noErrors({'data.ts':'const rules={require:"callId_equals_toolCallId"};export const checked=rules.require!=="other"'})
fails({'data.ts':'const hidden=globalThis.require;export const x=hidden("./x.js")'},'TS_LOADER_ESCAPE')
fails({'data.ts':'const hidden=globalThis["require"];export const x=hidden("./x.js")'},'TS_LOADER_ESCAPE')
fails({'data.ts':'export const hidden={require}'},'TS_LOADER_ESCAPE')
fails({'data.ts':'export const x=module.require(dynamicPath)'},'TS_DYNAMIC_DEPENDENCY')
noErrors({'context.ts':'export const prompt=(config:{context(path:string):string},path:string)=>config.context(path)'})
noErrors({'context.ts':'export const bridge=(surface:{context():Promise<unknown>})=>surface.context()'})
fails({'context.ts':'export const x=require.context("./features")'},'TS_OPAQUE_MODULE_LOADER')
fails({'context.ts':'export const x=import.meta.glob("./features/*.ts")'},'TS_OPAQUE_MODULE_LOADER')
fails({'context.ts':'export const x=import.meta["glob"]("./features/*.ts")'},'TS_OPAQUE_MODULE_LOADER')
// A public static member declaration must prove its out-of-line identity,
// without making missing includes or leaf-to-leaf calls acceptable.
for(const visible of [true,false]){
 const sdk={id:'lib/sdk'},consumer={id:'package/app'},diagnostics=[]
 const header={file:'lib/sdk/include/sdk',unit:'sdk-contract',owner:sdk,role:'contract',edges:[],text:'namespace sdk { class Client { public: static int connect(); }; }'}
 const implementation={file:'lib/sdk/src/client.public.cpp',unit:'sdk-client',owner:sdk,role:'public',edges:[],text:'namespace sdk { int Client::connect(){return 1;} }'}
 const caller={file:'package/app/src/run.public.cpp',unit:'app-run',owner:consumer,role:'public',edges:visible?[{kind:'include',target:header.file}]:[],text:'void run(){sdk::Client::connect();}'}
 for(const file of [header,implementation,caller])parseCpp(file,(rule)=>diagnostics.push(rule))
 assert.ok(header.cpp.declarations.some(d=>d.name==='sdk::Client::connect'))
 cppSymbolEdges({files:new Map([header,implementation,caller].map(file=>[file.file,file]))},rule=>diagnostics.push(rule))
 assert.equal(diagnostics.includes('CPP_UNDECLARED_SOURCE_REFERENCE'),!visible)
 assert.equal(caller.edges.at(-1).target,visible?header.file:implementation.file)
 count++
}
fails({'a.h':'void a();','a.cpp':'#include "a.h"\n#include "b.h"\nvoid a(){n::B::open();}','b.h':'namespace n { struct B { static int open(); }; }','b.cpp':'#include "b.h"\nnamespace n { int B::open(){return 1;} }'},'SOURCE_ROLE_BOUNDARY')
// Host/extension separation applies even to declared public exports and to
// transitive contracts: an intermediate neutral package cannot launder edges.
function hostExtensionProbe(sources){
 const files=new Map(),owners=new Map(),aliases=new Map()
 for(const [file,text] of Object.entries(sources)){
  const directory=file.split('/').slice(0,2).join('/')
  if(!owners.has(directory)){
   const name='@probe/'+directory.split('/')[1]
   const owner={id:directory,directory,kind:'application',manifest:{name,exports:'./src/api.public.ts'},publicEntries:new Set()}
   owners.set(directory,owner);aliases.set(name,owner)
  }
  files.set(file,{file,absolute:path.resolve('.verify-audit/virtual-root',file),text,ext:'.ts',language:'typescript',unit:file,owner:owners.get(directory),edges:[]})
 }
 const model={root:path.resolve('.verify-audit/virtual-root'),files,owners,aliases,cmake:[],skipped:new Map(),caseNames:new Map([...files.keys()].map(f=>[f.toLowerCase(),f]))},diagnostics=[]
 analyzeSourceModel(model,(rule,file,line,message,data)=>diagnostics.push({rule,file,line,message,data}))
 return diagnostics
}
for(const [from,to] of [['host/shell','plugins/probe'],['plugins/probe','host/shell']]){
 for(const spec of ['../../../'+to+'/src/api.public.js','@probe/'+to.split('/')[1]]){
  const diagnostics=hostExtensionProbe({
   [from+'/src/api.public.ts']:`import type {API} from '${spec}';export type Request=API`,
   [to+'/src/api.public.ts']:'export type API={id:string}'
  })
  assert.ok(diagnostics.some(d=>d.rule==='SOURCE_ROLE_BOUNDARY'&&d.message.startsWith('Host and extensions')),JSON.stringify(diagnostics));count++
 }
 const indirect=hostExtensionProbe({
  [from+'/src/api.public.ts']:'import type {API} from "@probe/protocol";export type Request=API',
  'package/protocol/src/api.public.ts':`export type {API} from '@probe/${to.split('/')[1]}'`,
  [to+'/src/api.public.ts']:'export type API={id:string}'
 })
 assert.ok(indirect.some(d=>d.rule==='INDIRECT_SOURCE_BOUNDARY'&&d.file.startsWith(from+'/')),JSON.stringify(indirect));count++
}
assert.deepEqual(hostExtensionProbe({
 'host/shell/src/api.public.ts':'import type {API} from "@probe/protocol";export type HostRequest=API',
 'plugins/probe/src/api.public.ts':'import type {API} from "@probe/protocol";export type PluginRequest=API',
 'package/protocol/src/api.public.ts':'export type API={operation:string,input:unknown}'
}),[]);count++
console.log('Source checker in-memory probes PASS: '+count+' (no repository test/artifact inspection)')

