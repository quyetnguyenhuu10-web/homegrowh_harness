import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {inventory,slash,within,exclusion} from './source_inventory.mjs'
import {parseTypeScript} from './source_typescript.mjs'
import {parseCpp,cppSymbolEdges} from './source_cpp.mjs'

const DEFAULT_ROOT=fileURLToPath(new URL('../..',import.meta.url))
const HEADER=new Set(['.h','.hh','.hpp','.hxx','.ipp','.inl',''])
const IMPL_CPP=new Set(['.c','.cc','.cpp','.cxx','.c++','.ixx','.cppm'])
const stem=f=>path.posix.basename(f.file).replace(/\.(?:[cm]?[jt]sx?|c(?:pp|xx|c|\+\+)?|h(?:pp|xx|h)?|ipp|inl|ixx|cppm)$/i,'')
const CPP_STANDARD=new Set(('algorithm any array atomic barrier bit bitset cassert cctype cerrno cfenv cfloat charconv chrono cinttypes ciso646 climits clocale cmath codecvt compare complex concepts condition_variable coroutine csetjmp csignal cstdalign cstdarg cstdbool cstddef cstdint cstdio cstdlib cstring ctgmath ctime cuchar cwchar cwctype deque exception execution expected filesystem flat_map flat_set format forward_list fstream functional future generator initializer_list iomanip ios iosfwd iostream istream iterator latch limits list locale map mdspan memory memory_resource mutex new numbers numeric optional ostream print queue random ranges ratio regex scoped_allocator semaphore set shared_mutex source_location span spanstream sstream stack stacktrace stdexcept stdfloat stop_token streambuf string string_view strstream syncstream system_error text_encoding thread tuple type_traits typeindex typeinfo unordered_map unordered_set utility valarray variant vector version assert.h ctype.h errno.h fenv.h float.h inttypes.h limits.h locale.h math.h setjmp.h signal.h stdalign.h stdarg.h stdatomic.h stdbool.h stddef.h stdint.h stdio.h stdlib.h stdnoreturn.h string.h tgmath.h threads.h time.h uchar.h wchar.h wctype.h').split(' '))
// External SDK/header identities, NOT exemptions for repository files. Resolution
// always checks project-owned headers first. Unknown headers fail closed.
const CPP_PLATFORM=new Set(('windows.h winsock2.h ws2tcpip.h winnt.h winternl.h processthreadsapi.h securitybaseapi.h sddl.h aclapi.h accctrl.h userenv.h lm.h lmapibuf.h lmaccess.h lmdfs.h authz.h bcrypt.h ncrypt.h wincrypt.h wincred.h dpapi.h cryptuiapi.h winhttp.h wininet.h wtsapi32.h tlhelp32.h psapi.h dbghelp.h synchapi.h jobapi2.h handleapi.h fileapi.h namedpipeapi.h ioapiset.h consoleapi.h processenv.h winbase.h winerror.h rpc.h rpcdce.h rpcndr.h objbase.h combaseapi.h oleauto.h shlobj.h shlwapi.h shellapi.h knownfolders.h propkey.h propvarutil.h winioctl.h setupapi.h cfgmgr32.h devpkey.h powrprof.h winreg.h avrt.h wincon.h winuser.h commctrl.h d3d11.h d3d12.h d2d1.h dwrite.h dxgi.h dxgi1_2.h dxgi1_6.h dcomp.h dwmapi.h uxtheme.h magnification.h gdiplus.h wincodec.h wingdi.h uiautomation.h uiautomationclient.h uiautomationcore.h uiautomationcoreapi.h oleacc.h roapi.h inspectable.h winstring.h fwpmu.h fwptypes.h fwpmtypes.h iphlpapi.h netioapi.h mstcpip.h mswsock.h versionhelpers.h winver.h initguid.h guiddef.h strsafe.h sdkddkver.h sdkddkver.h intrin.h immintrin.h xmmintrin.h emmintrin.h process.h io.h direct.h fcntl.h unistd.h poll.h pthread.h dlfcn.h dirent.h signal.h termios.h pty.h util.h spawn.h pwd.h grp.h sched.h langinfo.h netdb.h ifaddrs.h getopt.h arduino.h spi.h').split(' '))
const EXTERNAL_CPP_PREFIX=/^(?:sys\/|linux\/|arpa\/|netinet\/|net\/|mach\/|os\/|dispatch\/|wrl(?:\/|\.)|winrt\/|wil\/|WebView2\.h$|nlohmann\/|toml\+\+\/|toml\.hpp$|boost\/|fmt\/|curl\/|cpr\/|CLI\/CLI\.hpp$|openssl\/|sqlite3\.h$|uv\.h$|zlib\.h$|rapidjson\/|simdjson\.h$)/i

function classify(file,add){
 const name=stem(file),cpp=file.language==='cpp',header=cpp&&HEADER.has(file.ext)
 const inInclude=file.file.split('/').includes('include')
 if(/^(?:public|support_public|shared_leaf)$/i.test(name)||/\.(?:public|support_public|shared_leaf)$/i.test(name)&&! /\.(?:public|support_public|shared_leaf)$/.test(name))add('NON_CANONICAL_ROLE_NAME',file.file,1,'Role requires a nonempty responsibility stem and exact lowercase suffix',{name})
 if(inInclude&&cpp){file.role='contract';if(/\.(?:shared_leaf|support_public)$/.test(name))add('PRIVATE_ROLE_IN_PUBLIC_HEADERS',file.file,1,'Public include tree must not expose private leaf/support implementation');return}
 if(name.endsWith('.support_public'))file.role='support'
 else if(name.endsWith('.shared_leaf'))file.role='shared'
 else if(name.endsWith('.public'))file.role=header?'public-header':file.pureTypes?'contract':'public'
 else if(!cpp&&file.pureTypes)file.role='contract'
 else if(!cpp&&name==='index'){
  file.role='facade';if(!file.facadeOnly)add('FACADE_HAS_IMPLEMENTATION',file.file,1,'index is a contract/export facade, not an unlabeled orchestration implementation')
 }
 else if(cpp&&name==='main'&&file.owner.kind!=='library')file.role='entry'
 else file.role='leaf'
 if(/(?:^|\.)(?:support|shared|public_support|support-public|shared-leaf)(?:\.|$)/.test(name)||/(?:public|support_public|shared_leaf)\./.test(name.replace(/\.(?:public|support_public|shared_leaf)$/, '')))
  add('MALFORMED_ROLE_NAME',file.file,1,'Role suffix must appear once immediately before the extension',{name})
 if(!cpp&&/(?:^|\.)(?:types|contract|contracts)$/.test(name)&&!file.pureTypes)add('TYPE_CONTRACT_HAS_RUNTIME',file.file,1,'A types/contract module contains runtime implementation or value imports')
}
function sameUnit(a,b){return a.unit===b.unit&&a.language==='cpp'&&b.language==='cpp'}
function validateNames(model,add){
 const publicFiles=[...model.files.values()].filter(f=>f.role==='public')
 for(const file of model.files.values()){
  const name=stem(file)
  if(file.role==='shared'){
   const peers=[...model.files.values()].filter(f=>f.unit===file.unit),text=peers.map(f=>f.commentText??'').join('\n')
   const reason=text.match(/@shared-leaf-reason\s*:\s*([^\r\n]+)/),alternatives=text.match(/@shared-leaf-alternatives\s*:\s*([^\r\n]+)/)
   if(file===peers[0]&&(!reason||!alternatives||reason[1].trim().length<20||alternatives[1].trim().length<20))add('SHARED_LEAF_REQUIRES_JUSTIFICATION',file.file,1,'Shared Leaf is a last resort: document @shared-leaf-reason and @shared-leaf-alternatives once per unit; text still requires human review')
  }
  if(file.role==='support'){
   const prefix=name.slice(0,-'.support_public'.length)
   let candidates=publicFiles.filter(f=>f.owner.id===file.owner.id&&f.language===file.language&&prefix.startsWith(stem(f).slice(0,-'.public'.length)+'.')&&prefix.length>stem(f).slice(0,-'.public'.length).length+1)
   const longest=Math.max(0,...candidates.map(f=>stem(f).slice(0,-'.public'.length).length));candidates=candidates.filter(f=>stem(f).slice(0,-'.public'.length).length===longest)
   const ancestors=candidates.filter(f=>file.file.startsWith(path.posix.dirname(f.file)+'/'))
   if(ancestors.length===1)candidates=ancestors
   if(candidates.length!==1)add('SUPPORT_PUBLIC_OWNER',file.file,1,'Support must be <public-file>.<nonempty-group>.support_public with exactly one owning Public implementation',{candidates:candidates.map(f=>f.file)})
   else file.supportOwner=candidates[0].file
  }
  if(file.language==='cpp'&&HEADER.has(file.ext)&&['leaf','support'].includes(file.role)){
   const implementations=[...model.files.values()].filter(f=>f.unit===file.unit&&IMPL_CPP.has(f.ext))
   if(implementations.length!==1)add('CPP_HEADER_IMPLEMENTATION_PAIR',file.file,1,'Private leaf/support header must have exactly one matching implementation unit; header-only shared primitives require the explicit Shared Leaf role',{candidates:implementations.map(f=>f.file)})
  }
  if(file.language==='cpp'&&IMPL_CPP.has(file.ext)&&file.role!=='entry'&&file.role!=='public'){
   const headers=[...model.files.values()].filter(f=>f.unit===file.unit&&HEADER.has(f.ext))
   if(headers.length!==1)add('CPP_OWN_HEADER_REQUIRED',file.file,1,'Leaf/shared/support implementation requires exactly one same-stem private header',{candidates:headers.map(f=>f.file)})
   else file.ownHeader=headers[0].file
  }
  if(file.role==='public-header'){
   const impl=publicFiles.filter(f=>f.owner.id===file.owner.id&&f.unit===file.unit)
   if(impl.length!==1)add('ORPHAN_PUBLIC_HEADER',file.file,1,'Internal .public.h requires its matching .public.cpp implementation')
  }
 }
}
function sourceCandidates(relative){
 const s=slash(relative),out=[s]
 if(/\.d\.[cm]?ts$/.test(s))out.push(s.replace(/\.d\.[cm]?ts$/,'.ts'))
 if(/\.[cm]?jsx?$/.test(s))for(const ext of ['.ts','.tsx','.mts','.cts'])out.push(s.replace(/\.[cm]?jsx?$/,ext))
 if(!path.posix.extname(s))for(const ext of ['.ts','.tsx','.mts','.cts','.h','.hpp','.hh','.hxx'])out.push(s+ext)
 if(!path.posix.extname(s))for(const ext of ['.ts','.tsx','.mts','.cts'])out.push(s+'/index'+ext)
 return [...new Set(out)]
}
function exportedTargets(manifest,subpath){
 const exports=manifest.exports
 if(exports===undefined)return subpath==='.'?[manifest.module??manifest.main??'./index.js']:[]
 const values=value=>typeof value==='string'?[value]:value&&typeof value==='object'?Object.values(value).flatMap(values):[]
 if(typeof exports==='string'||Array.isArray(exports))return subpath==='.'?values(exports):[]
 if(!exports||typeof exports!=='object')return []
 if(!Object.keys(exports).some(k=>k.startsWith('.')))return subpath==='.'?values(exports):[]
 if(Object.hasOwn(exports,subpath))return values(exports[subpath])
 const patterns=Object.keys(exports).filter(k=>k.includes('*')).sort((a,b)=>b.length-a.length)
 for(const pattern of patterns){const [prefix,suffix]=pattern.split('*');if(subpath.startsWith(prefix)&&subpath.endsWith(suffix)){const middle=subpath.slice(prefix.length,subpath.length-suffix.length);return values(exports[pattern]).map(s=>s.replaceAll('*',middle))}}
 return []
}
function metadata(model,add){
 for(const owner of model.owners.values()){
  if(!owner.manifest)continue
  const flatten=value=>typeof value==='string'?[value]:value&&typeof value==='object'?Object.values(value).flatMap(flatten):[]
  for(const target of new Set(flatten(owner.manifest.exports))){
   if(target.includes('*')){add('WILDCARD_PUBLIC_EXPORT',owner.directory+'/package.json',1,'Strict public surfaces must enumerate entries, not expose a wildcard private tree',{target});continue}
   if(!/\.[cm]?[jt]sx?$/.test(target))continue
   const authored=[path.posix.join(owner.directory,target)]
   if(target.startsWith('./dist/'))authored.push(path.posix.join(owner.directory,'src',target.slice(7)),path.posix.join(owner.directory,target.slice(7)))
   const resolved=[...new Set(authored.flatMap(sourceCandidates).filter(p=>model.files.has(p)))]
   if(resolved.length!==1)add('PUBLIC_EXPORT_SOURCE_IDENTITY',owner.directory+'/package.json',1,'Public code export needs exactly one provable authored source identity; artifacts are not inspected',{target,candidates:resolved})
   else {const source=model.files.get(resolved[0]);owner.publicEntries.add(source.file);if(!['public','contract','facade'].includes(source.role))add('PUBLIC_EXPORT_PRIVATE_ROLE',source.file,1,'Declared public entry is implemented in an unlabeled leaf/shared/support file',{target,role:source.role})}
  }
  const deps={...owner.manifest.dependencies,...owner.manifest.optionalDependencies,...owner.manifest.peerDependencies}
  owner.dependencies=new Set(Object.keys(deps));owner.devDependencies=new Set(Object.keys(owner.manifest.devDependencies??{}));owner.dependencyOwners=new Map()
  for(const [name,spec] of Object.entries(deps)){
   let target=model.aliases.get(name)
   if(typeof spec==='string'&&/^(?:file|link):/.test(spec)){
    const local=slash(path.relative(model.root,path.resolve(model.root,owner.directory,spec.replace(/^(?:file|link):/,''))))
    target=model.owners.get(local)??target
    if(exclusion(local)||!within(model.root,path.resolve(model.root,local)))add('OPAQUE_LOCAL_DEPENDENCY',owner.directory+'/package.json',1,'Local dependency points outside authored package ownership',{name,specifier:spec,target:local})
    else if(!target)add('UNRESOLVED_LOCAL_DEPENDENCY',owner.directory+'/package.json',1,'Local dependency has no discoverable source owner',{name,specifier:spec,target:local})
   }
   if(typeof spec==='string'&&spec.startsWith('npm:')){const match=spec.match(/^npm:((?:@[^/]+\/)?[^@]+)(?:@|$)/);if(match)target=model.aliases.get(match[1])??target}
   if(target)owner.dependencyOwners.set(name,target)
  }
  const tsconfig=path.join(model.root,owner.directory,'tsconfig.json')
  // Read authored config only, never compiler output/node_modules. JSONC parser
  // is deliberately not used to invent an alias resolution: any local path alias
  // that cannot be resolved from a literal source import is a hard diagnostic.
  if(fs.existsSync(tsconfig))owner.hasTsconfig=true
  for(const [name,spec] of Object.entries(deps))if(owner.kind==='library'&&owner.dependencyOwners.has(name))add('LIBRARY_DEPENDS_ON_LIBRARY',owner.directory+'/package.json',1,'Independent library declares a dependency on another repository capability',{dependency:name,specifier:spec,target:owner.dependencyOwners.get(name).id})
 }
}
function resolveReferences(model,add){
 const headerSuffixes=new Map()
 for(const f of model.files.values())if(f.language==='cpp'&&HEADER.has(f.ext)){
  const parts=f.file.split('/');for(let i=0;i<parts.length;i++){const key=parts.slice(i).join('/');if(!headerSuffixes.has(key))headerSuffixes.set(key,[]);headerSuffixes.get(key).push(f.file)}
 }
 function existing(candidates){return [...new Set(candidates.flatMap(sourceCandidates).filter(s=>model.files.has(s)))]}
 function checkedPath(file,relative,ref){
  const absolute=path.resolve(model.root,relative),canonical=slash(path.relative(model.root,absolute))
  if(!within(model.root,absolute)){add('SOURCE_PATH_ESCAPE',file.file,ref.line,'Source reference escapes the repository',{specifier:ref.specifier});return null}
  if(exclusion(canonical)){add('SOURCE_DEPENDS_ON_EXCLUDED',file.file,ref.line,'Production source imports a test, fixture, third-party source tree or build artifact',{specifier:ref.specifier,target:canonical,category:exclusion(canonical)});return null}
  return canonical
 }
 function local(file,ref,candidates){
  const possible=existing(candidates)
  if(possible.length===1){
   const target=model.files.get(possible[0]);file.edges.push({...ref,target:target.file})
   if(file.language!=='cpp'&&!ref.typeOnly&&target.pureTypes)add('RUNTIME_SOURCE_NOT_PROVEN',file.file,ref.line,'Value import resolves only to declaration/type source; require an explicit authored runtime entry or import type',{specifier:ref.specifier,target:target.file})
   return target
  }
  if(possible.length>1){add('AMBIGUOUS_SOURCE_TARGET',file.file,ref.line,'Reference resolves to multiple authored source candidates',{specifier:ref.specifier,candidates:possible});return null}
  for(const candidate of candidates.flatMap(sourceCandidates)){
   const actual=model.caseNames.get(candidate.toLowerCase())
   if(actual&&actual!==candidate){add('SOURCE_PATH_CASE_MISMATCH',file.file,ref.line,'Import/include casing does not match authored source',{specifier:ref.specifier,target:actual});return null}
  }
  add('UNRESOLVED_SOURCE_REFERENCE',file.file,ref.line,'Cannot resolve dependency from authored source; no artifact/node_modules fallback',{specifier:ref.specifier,candidates})
  return null
 }
 for(const file of model.files.values())for(const ref of file.references??[]){
  const spec=ref.specifier
  if(!spec||spec.includes('\0')||/^[a-zA-Z]:|^\//.test(spec)||/^(?:file|https?|data):/i.test(spec)){
   add('NON_PORTABLE_SOURCE_REFERENCE',file.file,ref.line,'Absolute/URL dependency obscures source identity',{specifier:spec});continue
  }
  if(spec.includes('\\'))add('NON_CANONICAL_SOURCE_REFERENCE',file.file,ref.line,'Use canonical forward-slash source identities',{specifier:spec})
  if(file.language==='cpp'){
   const canonicalSpec=slash(spec),near=checkedPath(file,path.posix.join(path.posix.dirname(file.file),canonicalSpec),ref)
   if(!near)continue
   const owner=file.owner.directory
   const candidates=existing([near,...[owner+'/src/',owner+'/include/',owner+'/'].map(base=>path.posix.normalize(base+canonicalSpec))])
   if(candidates.length){
    const own=candidates.filter(p=>model.files.get(p).owner.id===file.owner.id)
    local(file,ref,own.length?own:candidates);continue
   }
   const all=headerSuffixes.get(canonicalSpec)??[]
   const sameOwner=all.filter(p=>model.files.get(p).owner.id===file.owner.id)
   if(sameOwner.length||all.length){local(file,ref,sameOwner.length?sameOwner:all);continue}
   if(!ref.quoted&&(CPP_STANDARD.has(canonicalSpec)||CPP_PLATFORM.has(canonicalSpec.toLowerCase())||EXTERNAL_CPP_PREFIX.test(canonicalSpec))){
     // Known SDKs never hide an authored header on a case-insensitive filesystem.
     const shadow=[...headerSuffixes].find(([name])=>name.toLowerCase()===canonicalSpec.toLowerCase())
     if(shadow)add('SOURCE_PATH_CASE_MISMATCH',file.file,ref.line,'Include casing does not match authored source; SDK fallback is forbidden',{specifier:spec,target:shadow[1][0]})
     continue
    }
   local(file,ref,[near]);continue
  }
  if(spec.startsWith('.')){
   const target=checkedPath(file,path.posix.join(path.posix.dirname(file.file),spec),ref)
   if(!target)continue
   if(!/\.(?:[cm]?[jt]sx?)$/.test(spec)&&path.posix.extname(spec)){
    // Styles/JSON/SVG are not source candidates, but must still be owned resources.
    const absolute=path.resolve(model.root,target)
    if(!fs.existsSync(absolute))add('MISSING_SOURCE_RESOURCE',file.file,ref.line,'Missing authored resource',{specifier:spec})
    else if(fs.lstatSync(absolute).isSymbolicLink())add('SOURCE_SYMLINK',file.file,ref.line,'Resource dependency crosses a symlink',{specifier:spec})
    else if(file.owner.directory&&!within(path.resolve(model.root,file.owner.directory),absolute))add('PRIVATE_RESOURCE_ESCAPE',file.file,ref.line,'Resource belongs to another source owner',{specifier:spec})
    continue
   }
   local(file,ref,[target]);continue
  }
  const packageName=spec.startsWith('@')?spec.split('/').slice(0,2).join('/'):spec.split('/')[0]
  const owner=file.owner.dependencyOwners?.get(packageName)??model.aliases.get(packageName)
  if(owner){
   const subpath=spec===packageName?'.':'.'+spec.slice(packageName.length)
   const targets=exportedTargets(owner.manifest,subpath)
   if(!targets.length){add('PACKAGE_PRIVATE_SUBPATH',file.file,ref.line,'Repository package does not export this entry',{specifier:spec,owner:owner.id});continue}
   const candidates=[]
   for(const target of targets){
    if(!target.startsWith('./')||target.includes('..')){add('INVALID_PACKAGE_EXPORT',file.file,ref.line,'Package export must be a contained authored/public target',{specifier:spec,target});continue}
    const rel=path.posix.join(owner.directory,target)
    if(!exclusion(rel))candidates.push(rel)
    // Mapping a declared output entry to authored source is NOT inspecting the
    // output. Multiple potential mappings are reported as ambiguous, never guessed.
    if(target.startsWith('./dist/'))candidates.push(path.posix.join(owner.directory,'src',target.slice('./dist/'.length)),path.posix.join(owner.directory,target.slice('./dist/'.length)))
   }
   const target=local(file,ref,candidates)
   if(target){target.publicEntry=true;file.edges.at(-1).packageEntry=true}
   continue
  }
  // Runtime built-ins are not npm packages. Recognize only Bun's SQLite
  // driver used by the Bun-owned database worker; unknown bun: specifiers
  // must still fail the ordinary undeclared-dependency audit.
  if(spec.startsWith('node:')||spec==='bun:sqlite')continue
  if(spec.startsWith('@hh/')){add('UNKNOWN_REPOSITORY_PACKAGE',file.file,ref.line,'Unknown first-party package identity',{specifier:spec});continue}
  const manifestOwner=file.owner.manifest?file.owner:model.owners.get('')
  // Source ownership, not a deployment/dependency-pruning audit: Electron and
  // build-time peers may be declared in devDependencies without hiding source.
  if(!manifestOwner?.dependencies?.has(packageName)&&!manifestOwner?.devDependencies?.has(packageName))add('UNDECLARED_EXTERNAL_IMPORT',file.file,ref.line,'External package is not declared by its source owner',{specifier:spec,owner:file.owner.id})
 }
}
function roleViolation(from,to,edge){
 const sameOwner=from.owner.id===to.owner.id
 if(!sameOwner){
  if((from.file.startsWith('host/')&&to.file.startsWith('plugins/'))||(from.file.startsWith('plugins/')&&to.file.startsWith('host/')))return 'Host and extensions must not import each other, including types/public exports; communicate through public protocol/API packages and invoke/IPC'
   if(from.owner.kind==='library')return 'Independent library must not depend on another repository owner (including types)'
  if(['leaf','shared','support','contract','public-header'].includes(from.role)&&!(to.role==='contract'&&(from.language==='cpp'?edge.kind!=='symbol-reference':edge.typeOnly)))return 'Private leaf/shared/support or declaration contract must not import another owner runtime Public API; compose at the owning Public entry'
  if(/^package\/sessions(?:_v2)?$/.test(from.owner.id)&&/^(?:host|plugins)\//.test(to.owner.id))return 'Session must not depend on Host/plugin implementation'
  if(from.language==='cpp')return to.role==='contract'&&to.file.split('/').includes('include')?null:'Cross-owner C++ dependency bypasses the public include contract'
  if(!edge.packageEntry)return 'Cross-owner source/dist alias bypasses the declared public package entry'
  if(!['public','contract','facade'].includes(to.role))return 'A package export points to an unlabeled private leaf/support implementation'
  return null
 }
 if(from.file===to.file)return edge.kind==='symbol-reference'?null:'Self import/include is not a source boundary'
 if(from.role==='entry')return sameUnit(from,to)||['public','contract','facade','public-header'].includes(to.role)?null:'Application entry must compose public contracts, not private leaf/support implementations'
 if(from.role==='public'){
  if(to.role==='support')return to.supportOwner===from.file?null:'Public may consume only its own directly owned support group'
  if(to.role==='public-header')return sameUnit(from,to)?null:'Public may include only its own .public.h'
  return ['leaf','shared','contract'].includes(to.role)?null:'Public must orchestrate leaves directly, not another Public/entry/barrel'
 }
 if(from.role==='support'){
  if(sameUnit(from,to))return null
  return ['leaf','shared','contract'].includes(to.role)?null:'support_public may consume only leaves, valid Shared Leaf and declaration-only contracts; never Public/support/barrels'
 }
 if(from.role==='leaf'){
  if(sameUnit(from,to))return null
  if(to.role==='shared')return null
  if(to.role==='contract'&&(from.language==='cpp'||edge.typeOnly))return null
  return 'Leaf must not depend on another leaf/Public/support/barrel, including type-only implementation imports'
 }
 if(from.role==='shared'){
  if(sameUnit(from,to))return null
  if(to.role==='contract'&&(from.language==='cpp'||edge.typeOnly))return null
  return 'shared_leaf must not depend on leaf/Public/support/another shared_leaf'
 }
 if(from.role==='contract'||from.role==='public-header'){
  return ['contract','public-header'].includes(to.role)&&(from.language==='cpp'||edge.typeOnly)?null:'Contract/header exposes or depends on runtime/private implementation'
 }
 if(from.role==='facade')return ['public','contract'].includes(to.role)&&edge.kind==='re-export'?null:'Facade may re-export Public/contracts only; not hide leaf/support composition'
 return 'Unclassified role cannot establish a safe boundary'
}
function validateGraph(model,add){
 for(const file of model.files.values()){
  if(file.ownHeader&&!file.edges.some(e=>e.target===file.ownHeader&&e.kind==='include'))add('CPP_MISSING_OWN_HEADER_INCLUDE',file.file,1,'Implementation does not directly include its own private header',{expected:file.ownHeader})
  for(const edge of file.edges){
   const target=model.files.get(edge.target);if(!target)continue
   if(file.language==='cpp'&&edge.kind==='include'&&IMPL_CPP.has(target.ext))add('CPP_INCLUDE_IMPLEMENTATION',file.file,edge.line,'Never include implementation translation units',{target:target.file})
   const reason=roleViolation(file,target,edge)
   if(reason)add('SOURCE_ROLE_BOUNDARY',file.file,edge.line,reason,{fromRole:file.role,toRole:target.role,target:target.file,kind:edge.kind,specifier:edge.specifier,analysis:edge.analysis??'syntactic-dependency'})
  }
  // Re-export/type-contract indirection is checked at the original caller too.
  // Keep shortest witnesses, not every possible path through a cycle.
  const queue=file.edges.filter(e=>['facade','contract','public-header'].includes(model.files.get(e.target)?.role)).map(e=>({edge:e,via:[file.file,e.target],typeOnly:e.typeOnly}))
  const visited=new Set([file.file])
  for(let i=0;i<queue.length;i++){
   const item=queue[i],middle=model.files.get(item.edge.target);if(!middle||visited.has(middle.file))continue;visited.add(middle.file)
   for(const edge of middle.edges){
    const target=model.files.get(edge.target);if(!target||target.file===file.file)continue
    const projected={...edge,typeOnly:item.typeOnly||edge.typeOnly,packageEntry:item.edge.packageEntry,
      // A facade re-exporting a declaration contract is still re-exporting its
      // transitive type dependencies, not executing the contract's import edge.
      kind:file.role==='facade'&&item.edge.kind==='re-export'?'re-export':edge.kind}
    const reason=roleViolation(file,target,projected)
    if(reason)add('INDIRECT_SOURCE_BOUNDARY',file.file,item.edge.line,'Forbidden dependency through contract/re-export indirection',{reason,target:target.file,via:[...item.via,target.file]})
    if(['facade','contract','public-header'].includes(target.role))queue.push({edge:projected,via:[...item.via,target.file],typeOnly:projected.typeOnly})
   }
  }
 }
 // Collapse .h/.cpp into logical leaf units. The legitimate own-header edge is
 // not a cycle; every other cycle, including type-only import cycles, is an error.
 const adjacency=new Map()
 for(const file of model.files.values()){
  if(!adjacency.has(file.unit))adjacency.set(file.unit,new Set())
  for(const e of file.edges){const target=model.files.get(e.target);if(target&&target.unit!==file.unit)adjacency.get(file.unit).add(target.unit)}
 }
 const state=new Map(),stack=[],reported=new Set()
 function dfs(unit){
  state.set(unit,1);stack.push(unit)
  for(const next of adjacency.get(unit)??[]){
   if(!state.has(next))dfs(next)
   else if(state.get(next)===1){const cycle=stack.slice(stack.indexOf(next)).concat(next),key=[...new Set(cycle)].sort().join('|');if(!reported.has(key)){reported.add(key);const source=[...model.files.values()].find(f=>f.unit===unit);add('SOURCE_DEPENDENCY_CYCLE',source.file,1,'Production source contains a dependency cycle',{cycle})}}
  }
  stack.pop();state.set(unit,2)
 }
 for(const unit of adjacency.keys())if(!state.has(unit))dfs(unit)
}
export function analyzeSourceModel(model,add){
 for(const file of model.files.values()){
  if(file.language==='cpp')parseCpp(file,add);else parseTypeScript(file,add)
  classify(file,add)
 }
 if(!model.files.size)add('EMPTY_SOURCE_INVENTORY','.',1,'No authored C++/TypeScript source discovered; cannot report PASS')
 metadata(model,add);validateNames(model,add);resolveReferences(model,add);cppSymbolEdges(model,add);validateGraph(model,add)
}
export function checkSourceBoundaries(root=DEFAULT_ROOT,{language='all'}={}){
 const diagnostics=[],dedupe=new Set()
 const add=(rule,file,line,message,data={})=>{const item={rule,file:slash(file),line,message,data};const key=JSON.stringify(item);if(!dedupe.has(key)){dedupe.add(key);diagnostics.push(item)}}
 const model=inventory(path.resolve(root),add)
 analyzeSourceModel(model,add)
 const selected=diagnostics.filter(d=>language==='all'||!model.files.has(d.file)||(language==='cpp')===(model.files.get(d.file).language==='cpp'))
 selected.sort((a,b)=>a.file.localeCompare(b.file)||a.line-b.line||a.rule.localeCompare(b.rule))
 const counts={};for(const d of selected)counts[d.rule]=(counts[d.rule]??0)+1
 const languages={};for(const f of model.files.values())languages[f.language]=(languages[f.language]??0)+1
 const approvedExceptions=[...model.files.values()].flatMap(f=>(f.approvedExceptions??[]).map(e=>({file:f.file,...e})))
 return {schemaVersion:1,scope:'authored-production-source-only',root:path.resolve(root),passed:selected.length===0,summary:{files:model.files.size,languages,owners:model.owners.size,edges:[...model.files.values()].reduce((n,f)=>n+f.edges.length,0),violations:selected.length,rules:counts,approvedExceptions:approvedExceptions.length,excludedPaths:model.skipped.size},approvedExceptions,exclusions:[...model.skipped].map(([file,reason])=>({file,reason})),limitations:['No compilation, runtime/test/artifact verification. All C++ preprocessor branches are inspected syntactically.','The single approved PluginRegistry manifest import remains dynamically resolved at runtime; this audit verifies only its exact call site, not every possible plugin module.','C++ symbol bindings are a conservative lexical index, not a compiler semantic AST; ambiguous bindings fail. Templates/macros/ADL/member-pointer dispatch and callback targets still require compiler/manual review.','Static graph checks cannot prove that a Shared Leaf justification is truthful, that a module is not orchestrating hidden policy, or that runtime ownership/error/lifecycle semantics are correct.'],diagnostics:selected}
}
function sarif(result){return {version:'2.1.0',$schema:'https://json.schemastore.org/sarif-2.1.0.json',runs:[{tool:{driver:{name:'hh-source-boundaries',rules:Object.keys(result.summary.rules).map(id=>({id,shortDescription:{text:id}}))}},results:result.diagnostics.map(d=>({ruleId:d.rule,level:'error',message:{text:d.message+' '+JSON.stringify(d.data)},locations:[{physicalLocation:{artifactLocation:{uri:d.file},region:{startLine:d.line}}}]})),properties:{summary:result.summary,limitations:result.limitations}}]}}
export function main(args=process.argv.slice(2)){
 let root=DEFAULT_ROOT,format='text',language='all',limit=80
 for(let i=0;i<args.length;i++){
  const arg=args[i]
  if(arg==='--root'&&args[i+1])root=path.resolve(args[++i])
  else if(arg==='--format'&&['text','json','sarif'].includes(args[i+1]))format=args[++i]
  else if(arg==='--language'&&['all','cpp','ts'].includes(args[i+1]))language=args[++i]
  else if(arg==='--max-diagnostics'&&/^\d+$/.test(args[i+1]??''))limit=Number(args[++i])
  else if(arg==='--help'){console.log('Usage: node scripts/architecture/check_source_boundaries.mjs [--root DIR] [--language all|cpp|ts] [--format text|json|sarif] [--max-diagnostics N]\nRead-only source audit. N=0 prints all diagnostics. One explicit PluginRegistry manifest import exception; no baseline, build, test, artifact or dependency installation.');return 0}
  else throw Error('Unknown/invalid argument: '+arg)
 }
 const result=checkSourceBoundaries(root,{language})
 if(format==='json')console.log(JSON.stringify(result,null,2))
 else if(format==='sarif')console.log(JSON.stringify(sarif(result),null,2))
 else{
  console.log('Strict production source boundaries (C++ + TypeScript; no tests/artifacts)')
  console.log(JSON.stringify(result.summary,null,2))
  for(const e of result.approvedExceptions)console.log(`APPROVED_EXCEPTION ${e.rule} ${e.file}:${e.line}: ${e.reason}`)
  for(const d of limit?result.diagnostics.slice(0,limit):result.diagnostics)console.log(`FAIL ${d.rule} ${d.file}:${d.line}: ${d.message}\n  ${JSON.stringify(d.data)}`)
  if(limit&&result.diagnostics.length>limit)console.log(`... ${result.diagnostics.length-limit} further diagnostics; --max-diagnostics 0 or --format json prints the COMPLETE findings.`)
  for(const line of result.limitations)console.log('LIMIT: '+line)
  console.log(result.passed?'PASS: authored source boundary gate':'FAIL: source violations remain; none baselined or suppressed')
 }
 return result.passed?0:1
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{process.exitCode=main()}catch(cause){console.error(JSON.stringify({source:'source_boundary_checker',operation:'scan_source',type:'analysis_error',message:'Source analysis failed; no PASS is available',data:[],causes:[{source:'node',operation:'source_analysis',type:cause.code??cause.name??'error',message:cause.message??String(cause),data:[{stack:cause.stack??'',path:cause.path,syscall:cause.syscall}],causes:[]}]},null,2));process.exitCode=2}
}
