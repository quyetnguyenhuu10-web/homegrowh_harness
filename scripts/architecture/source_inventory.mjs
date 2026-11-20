import fs from 'node:fs'
import path from 'node:path'

export const slash = value => value.replaceAll('\\', '/')
export const CPP = new Set(['.c','.cc','.cpp','.cxx','.c++','.h','.hh','.hpp','.hxx','.ipp','.inl','.ixx','.cppm'])
export const TS = new Set(['.ts','.tsx','.mts','.cts'])
const JS = new Set(['.js','.jsx','.mjs','.cjs'])
// Category exclusions only. No gitignore, baseline, per-file exemptions or git index:
// untracked first-party source is checked too. Imports INTO excluded paths fail.
const EXCLUDED = new Map([
 ...['test','tests','__tests__','integration-tests','integration_tests','fixtures','__fixtures__','fixture','bench','benches','benchmark','benchmarks','fuzz','fuzzing','demo','demos','example','examples'].map(n=>[n,'non-production']),
  ...['node_modules','dist','out','build','.build','.lake','.elan','build-lint','Debug','Release','release-dist','executable','artifacts','coverage','test-results','test-output','test-output','CMakeFiles','Testing','.git','.deps','.account_sandbox','.hh_stress','.hh_tft_compile','terminal_history','.cache','.bun','.next','.vite','.turbo','.venv','__pycache__','vendor','third_party','third-party','external','vcpkg_installed','Microsoft'].map(n=>[n,'dependency-or-output']),
])
export function exclusion(relative) {
 const parts=slash(relative).split('/')
 for(const part of parts){if(EXCLUDED.has(part))return EXCLUDED.get(part);if(/^(?:\.verify-|\.test-artifacts|\.consumer-|build-|cmake-build-)/.test(part))return 'dependency-or-output'}
 const name=parts.at(-1)
 if(/(?:^|[._-])(?:test|spec|bench|benchmark|fuzz)(?:[._-]|$)/i.test(name))return 'non-production'
 return null
}
export function within(root, file) {const rel=path.relative(root,file);return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep))}
export function location(text,index=0){const prefix=text.slice(0,index),line=prefix.split('\n').length;return {line,column:index-(prefix.lastIndexOf('\n')+1)+1}}
export function inventory(root, add) {
 const files=new Map(),manifests=new Map(),cmake=[],skipped=new Map(),caseNames=new Map()
 const skip=(name,reason)=>skipped.set(name,reason)
 function walk(dir){
  let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true})}catch(cause){add('SOURCE_IO_ERROR',slash(path.relative(root,dir)),1,'Cannot enumerate source',{cause:{message:cause.message,code:cause.code,syscall:cause.syscall}});return}
  for(const item of entries){
   const absolute=path.join(dir,item.name),relative=slash(path.relative(root,absolute)),why=exclusion(relative)
   if(why){skip(relative,why);continue}
   if(item.isSymbolicLink()) {add('SOURCE_SYMLINK',relative,1,'Source/dependency ownership cannot be established through a symlink or junction');continue}
   if(item.isDirectory()){walk(absolute);continue}
   if(!item.isFile())continue
   if(item.name==='package.json'){
    try{manifests.set(slash(path.relative(root,dir)),{...JSON.parse(fs.readFileSync(absolute,'utf8')),directory:slash(path.relative(root,dir))})}
    catch(cause){add('MANIFEST_PARSE_ERROR',relative,1,'Cannot establish package identity',{cause:{message:cause.message,code:cause.code}})}
    continue
   }
   if(item.name==='CMakeLists.txt'){cmake.push(relative);continue}
   const ext=path.extname(item.name).toLowerCase()
   const language=CPP.has(ext)||(!ext&&relative.split('/').includes('include'))?'cpp':TS.has(ext)?'typescript':JS.has(ext)&&relative.split('/').includes('src')?'javascript':null
   if(!language)continue
   const folded=relative.toLowerCase()
   if(caseNames.has(folded))add('CASE_COLLISION',relative,1,'Source files differ only in case',{other:caseNames.get(folded)})
   caseNames.set(folded,relative)
   try {
    const text=fs.readFileSync(absolute,'utf8')
    if(text.includes('\u0000'))add('SOURCE_NUL',relative,1,'NUL byte in source; analysis would be incomplete')
    files.set(relative,{file:relative,absolute,text,ext,language,edges:[],role:null,unit:relative.replace(/\.(?:cpp|cxx|cc|c|h|hpp|hh|hxx|inl|ipp)$/i,''),owner:null})
   }catch(cause){add('SOURCE_IO_ERROR',relative,1,'Cannot read source',{cause:{message:cause.message,code:cause.code,syscall:cause.syscall}})}
  }
 }
 walk(root)
 const owners=new Map(),aliases=new Map()
 for(const [dir,manifest] of manifests){
  const generic=dir.startsWith('lib/')||Array.isArray(manifest.files)&&manifest.files.includes('dist')&&!!manifest.exports
  owners.set(dir,{id:dir||'.',directory:dir,kind:generic?'library':'application',manifest,publicEntries:new Set()})
  if(typeof manifest.name==='string'){
   const prior=aliases.get(manifest.name)
   if(prior&&prior.directory!==dir)add('DUPLICATE_PACKAGE_NAME',(dir?dir+'/':'')+'package.json',1,'Ambiguous repository package identity',{name:manifest.name,other:prior.directory})
   else aliases.set(manifest.name,owners.get(dir))
  }
 }
 for(const file of files.values()){
  const parts=file.file.split('/');let selected
  for(let i=parts.length-1;i>0;i--){const dir=parts.slice(0,i).join('/');if(owners.has(dir)){selected=owners.get(dir);break}}
  if(!selected||selected.directory===''){
   const dir=['lib','package','host','plugins'].includes(parts[0])&&parts.length>2?parts.slice(0,2).join('/'):'@root'
   if(!owners.has(dir))owners.set(dir,{id:dir,directory:dir==='@root'?'':dir,kind:dir.startsWith('lib/')?'library':'application',manifest:null,publicEntries:new Set()})
   selected=owners.get(dir)
  }
  file.owner=selected
 }
 return {root,files,owners,aliases,cmake,skipped,caseNames}
}
