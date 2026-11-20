import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile, readFile, rm, lstat, copyFile } from "node:fs/promises"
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
  await writeFile(path.join(fixture,"package.json"),JSON.stringify({name:"independent-consumer",private:true,type:"module",dependencies:{"@hh/native-file-lock":"file:./"+packed.filename}}))
  npm(["install","--offline","--ignore-scripts","--no-audit","--no-fund","--cache",path.join(fixture,".empty-cache")],fixture)
  assert.equal((await lstat(path.join(fixture,"node_modules/@hh/native-file-lock"))).isSymbolicLink(),false)
  const source=path.resolve(root,"src/index.ts")
  await writeFile(path.join(fixture,"consumer.mjs"),`
import assert from "node:assert/strict"
import {readFile} from "node:fs/promises"
import * as sdk from "@hh/native-file-lock"
await assert.rejects(readFile(${JSON.stringify(source)},"utf8"),{code:"ERR_ACCESS_DENIED"})
const client = sdk.createNativeFileLockClient({executable:process.execPath})
assert.equal(typeof client.open,"function")
assert.equal(sdk.isFileLockContention({source:"file_lock",operation:"open",type:"system_error",message:"native",data:[{api:"CreateFileW",code:32}],causes:[]},"win32"),true)

await assert.rejects(import("@hh/native-file-lock/src/index.ts"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
await assert.rejects(import("@hh/native-file-lock/dist/index.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"})
console.log("isolated-consumer-ok")
`)
  const permission=Number(process.versions.node.split(".")[0])>=23?"--permission":"--experimental-permission"
  assert.match(run([permission,"--allow-fs-read="+fixture,path.join(fixture,"consumer.mjs")],fixture),/isolated-consumer-ok/)
  // Import isolation above grants no child-process permission. Separately
  // exercise the installed client against a copied protocol peer, not repo source.
  await copyFile(path.resolve(root,"tests/fixtures/peer.mjs"),path.join(fixture,"peer.mjs"))
  await writeFile(path.join(fixture,"file.txt"),"baseline")
  await writeFile(path.join(fixture,"native-consumer.mjs"),`
import assert from "node:assert/strict"
import {fileURLToPath} from "node:url"
import {createNativeFileLockClient} from "@hh/native-file-lock"
const held=await createNativeFileLockClient({executable:process.execPath,args:[fileURLToPath(new URL("./peer.mjs",import.meta.url))]}).open(fileURLToPath(new URL("./file.txt",import.meta.url)))
try{await held.write("changed");assert.equal(await held.read(),"changed");await held.commit()}finally{await held.close()}
console.log("packed-native-client-ok")
`)
  assert.match(run([path.join(fixture,"native-consumer.mjs")],fixture),/packed-native-client-ok/)

  await writeFile(path.join(fixture,"consumer.ts"),"import {createNativeFileLockClient,type LockedFile,type FileLockError} from \"@hh/native-file-lock\"\nconst client=createNativeFileLockClient({executable:\"native\",args:[\"--\",\"file_lock\"]})\nconst held:Promise<LockedFile>=client.open(\"file\")\nconst error:FileLockError={source:\"test\",operation:\"read\",type:\"test\",message:\"test\",data:[],causes:[]}\nvoid [held,error]\n")
  for(const mode of ["NodeNext","Bundler"]){
   await writeFile(path.join(fixture,"tsconfig.json"),JSON.stringify({compilerOptions:{target:"ES2022",module:mode==="Bundler"?"ESNext":"NodeNext",moduleResolution:mode,strict:true,lib:["ES2022"],types:[],noEmit:true},include:["consumer.ts"]}))
   run([path.resolve(root,"node_modules/typescript/bin/tsc"),"-p",path.join(fixture,"tsconfig.json")],fixture)
  }
  const manifest=JSON.parse(await readFile(path.join(fixture,"node_modules/@hh/native-file-lock/package.json"),"utf8"))
  assert.deepEqual(manifest.dependencies??{},{});assert.deepEqual(manifest.peerDependencies??{},{})
  for(const hook of ["preinstall","install","postinstall","prepare"])assert.equal(manifest.scripts[hook],undefined)
 }finally{await rm(fixture,{recursive:true,force:true})}
})
