import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile, readFile, rm, lstat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
const root=fileURLToPath(new URL("..",import.meta.url))
function run(args,cwd){
 const result=spawnSync(process.execPath,args,{cwd,encoding:"utf8",windowsHide:true})
 assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);return result.stdout
}
const npm=(args,cwd)=>{assert.ok(process.env.npm_execpath,"Run with npm test");return run([process.env.npm_execpath,...args],cwd)}
function outside(source,consumer,paths=path){const rel=paths.relative(source,consumer);return rel===".."||rel.startsWith(".."+paths.sep)||paths.isAbsolute(rel)}
test("isolation path checks handle Windows drives/UNC and reject source descendants",()=>{
 assert.equal(outside("D:\\sdk\\src","C:\\Temp\\consumer",path.win32),true)
 assert.equal(outside("D:\\sdk\\src","D:\\sdk\\src\\..consumer",path.win32),false)
 assert.equal(outside("D:\\sdk\\src","D:\\sdk\\src",path.win32),false)
 assert.equal(outside("D:\\sdk\\src","\\\\server\\share\\consumer",path.win32),true)
 assert.equal(outside("/sdk/src","/sdk/.test-artifacts/consumer",path.posix),true)
})
test("real packed consumer installs offline with an empty cache and cannot read repository source",async()=>{
 const scratch=path.resolve(root,".test-artifacts");await mkdir(scratch,{recursive:true})
 const fixture=await mkdtemp(path.join(scratch,"consumer-"))
 try{
  assert.ok(outside(path.resolve(root,"src"),fixture))
  const packed=JSON.parse(npm(["pack","--json","--ignore-scripts","--pack-destination",fixture],root))[0]
  assert.ok(packed.files.every(f=>/^(?:dist\/|README\.md$|package\.json$)/.test(f.path)))
  assert.ok(packed.files.some(f=>f.path==="README.md"))
  await writeFile(path.join(fixture,"package.json"),JSON.stringify({name:"independent-consumer",private:true,type:"module",dependencies:{"@hh/composer-selection-core":"file:./"+packed.filename}}))
  npm(["install","--offline","--ignore-scripts","--no-audit","--no-fund","--cache",path.join(fixture,".empty-cache")],fixture)
  assert.equal((await lstat(path.join(fixture,"node_modules/@hh/composer-selection-core"))).isSymbolicLink(),false)
  const source=path.resolve(root,"src/index.ts")
  await writeFile(path.join(fixture,"consumer.mjs"),`
import assert from "node:assert/strict"
import {readFile} from "node:fs/promises"
import * as sdk from "@hh/composer-selection-core"
import {validateComposerItems} from "@hh/composer-selection-core/selection"
import {searchModels} from "@hh/composer-selection-core/search"
assert.strictEqual(sdk.validateComposerItems,validateComposerItems)
assert.strictEqual(sdk.searchModels,searchModels)
await assert.rejects(readFile(${JSON.stringify(source)},"utf8"),{code:"ERR_ACCESS_DENIED"})
const items=[{id:'model',label:'Model',options:[{label:'One',value:'one'}]}]
sdk.validateComposerItems(items)
assert.deepEqual(sdk.selectedItems(items,sdk.initialSelection(items)),{model:'one'})
assert.equal(sdk.searchModels([{model_id:'m',name:'Ánh',provider:'p'}],'anh').length,1)

await assert.rejects(import("@hh/composer-selection-core/src/index.ts"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
await assert.rejects(import("@hh/composer-selection-core/dist/index.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
console.log("isolated-consumer-ok")
`)
  const permission=Number(process.versions.node.split(".")[0])>=23?"--permission":"--experimental-permission"
  assert.match(run([permission,"--allow-fs-read="+fixture,path.join(fixture,"consumer.mjs")],fixture),/isolated-consumer-ok/)

  await writeFile(path.join(fixture,"consumer.ts"),"import {initialSelection,selectedItems,searchModels,type ComposerItem} from '@hh/composer-selection-core'\nconst items:ComposerItem[]=[{id:'choice',label:'Choice',options:[{label:'Yes',value:true}]}]\nconst selected:Record<string,unknown>=selectedItems(items,initialSelection(items))\nconst rows=searchModels([{model_id:'m',name:'M',provider:'p',extra:1}],'m')\nconst extra:number=rows[0].extra\nvoid [selected,extra]\n")
  for(const mode of ["NodeNext","Bundler"]){
   await writeFile(path.join(fixture,"tsconfig.json"),JSON.stringify({compilerOptions:{target:"ES2022",module:mode==="Bundler"?"ESNext":"NodeNext",moduleResolution:mode,strict:true,lib:["ES2022"],types:[],noEmit:true},include:["consumer.ts"]}))
   run([path.resolve(root,"node_modules/typescript/bin/tsc"),"-p",path.join(fixture,"tsconfig.json")],fixture)
  }
  const manifest=JSON.parse(await readFile(path.join(fixture,"node_modules/@hh/composer-selection-core/package.json"),"utf8"))
  assert.deepEqual(manifest.dependencies??{},{});assert.deepEqual(manifest.peerDependencies??{},{})
  for(const hook of ["preinstall","install","postinstall","prepare"])assert.equal(manifest.scripts[hook],undefined)
 }finally{await rm(fixture,{recursive:true,force:true})}
})
