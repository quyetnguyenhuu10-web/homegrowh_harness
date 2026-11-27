import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { application: plugin } = require('../dist/plugin.cjs')
const { exec } = require('dugite')
const git = async (path, args) => { const result=await exec(args,path);assert.equal(result.exitCode,0,result.stderr) }
const commit = path => git(path,['-c','user.name=Test','-c','user.email=t@invalid.example','commit','-m','fixture'])

test('existing Git panel RPC uses real selected diffs across Git -> Git -> non-Git -> Git without a new instance', async () => {
  const parent=resolve(import.meta.dirname,'../../../.verify-audit')
  await mkdir(parent,{recursive:true})
  const fixture=await mkdtemp(join(parent,'overview-rpc-'))
  const [a,b,non]=['a','b','non'].map(name=>join(fixture,name))
  const previous=process.env.GIT_CEILING_DIRECTORIES
  process.env.GIT_CEILING_DIRECTORIES=fixture
  const instanceId='overview-rpc-'+crypto.randomUUID()
  let opened=false
  try {
    for(const path of [a,b,non]) await mkdir(path)
    await git(a,['init','-b','main']);await writeFile(join(a,'file.txt'),'base\n');await git(a,['add','.']);await commit(a)
    await git(a,['checkout','-b','feature']);await writeFile(join(a,'file.txt'),'feature\n');await git(a,['add','.']);await commit(a)
    const head=(await exec(['rev-parse','HEAD'],a)).stdout.trim()
    await writeFile(join(a,'staged.txt'),'one\ntwo\n');await git(a,['add','staged.txt'])
    await writeFile(join(a,'file.txt'),'feature\nworking\n')
    await git(b,['init','-b','main']);await writeFile(join(b,'file.txt'),'base\n');await git(b,['add','.']);await commit(b)
    await writeFile(join(b,'file.txt'),'base\none\ntwo\nthree\n')
    const mounted=await plugin.request("open", {instanceId,repositoryPath:a});opened=true
    assert.equal(mounted.ready,true)
    const rpc=async(operation,args={})=>{
      const response=await fetch(new URL('api',mounted.url),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation,args})})
      const result=await response.json();assert.equal(result.error,null,JSON.stringify(result.error));return result.value
    }
    assert.equal((await rpc('repository_status')).git,true)
    const counts=async(scope,base,commit)=>{const result=await rpc('changes',{scope,base,commit});assert.equal(result.countsReady,true);return [result.additions,result.deletions]}
    assert.deepEqual(await counts('branch','main'),[4,1])
    assert.deepEqual(await counts('committed','main'),[1,1])
    assert.deepEqual(await counts('committed','main',head),[1,1])
    assert.deepEqual(await counts('staged'),[2,0])
    assert.deepEqual(await counts('unstaged'),[1,0])
    assert.deepEqual(await counts('uncommitted'),[3,0])
    await writeFile(join(a,'file.txt'),'feature\nworking\nrefresh\n')
    assert.deepEqual(await counts('branch','main'),[5,1])
    await rpc('set_repository',{repositoryPath:b});assert.equal((await rpc('repository_status')).root.path,b)
    assert.deepEqual(await counts('uncommitted'),[3,0])
    await rpc('set_repository',{repositoryPath:non});assert.equal((await rpc('repository_status')).git,false)
    const invalid=await fetch(new URL('api',mounted.url),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation:'changes',args:{scope:'branch'}})})
    const failed=await invalid.json();assert.equal(failed.value,null);assert.ok(failed.error,'non-Git did not return a real error')
    await rpc('set_repository',{repositoryPath:a});assert.equal((await rpc('repository_status')).git,true)
    assert.deepEqual(await counts('branch','main'),[5,1])
    // Existing plugin serializes repository changes; same URL/instance remains usable.
    await Promise.all([rpc('set_repository',{repositoryPath:b}),rpc('set_repository',{repositoryPath:non}),rpc('set_repository',{repositoryPath:a})])
    assert.equal((await rpc('repository_status')).root.path,a)
    assert.deepEqual(await counts('branch','main'),[5,1])
  } finally {
    if(opened) assert.deepEqual(await plugin.request("close", {instanceId}),{closed:true})
    if(previous===undefined)delete process.env.GIT_CEILING_DIRECTORIES;else process.env.GIT_CEILING_DIRECTORIES=previous
    await rm(fixture,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  }
})
