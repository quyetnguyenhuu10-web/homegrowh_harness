import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {parse} from '@babel/parser'
import traverseModule from '@babel/traverse'
import generatorModule from '@babel/generator'
import * as t from '@babel/types'
import {inventory,slash,within,exclusion} from './source_inventory.mjs'

const traverse=traverseModule.default??traverseModule
const generate=generatorModule.default??generatorModule
const DEFAULT_ROOT=fileURLToPath(new URL('../..',import.meta.url))
const hash=text=>createHash('sha256').update(text).digest('hex')
const parseFile=(text,file)=>parse(text,{sourceType:'unambiguous',plugins:['typescript',...(file.endsWith('.tsx')?['jsx']:[])],createImportExpressions:true,errorRecovery:false})
const print=node=>generate(node,{comments:true}).code
const publicName=node=>node?.name??node?.value
const clean=node=>{
 if(Array.isArray(node))return node.map(clean)
 if(!node||typeof node!=='object')return node
 return Object.fromEntries(Object.entries(node).filter(([k])=>!['start','end','loc','extra','leadingComments','trailingComments','innerComments','comments','tokens','errors'].includes(k)).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,clean(v)]))
}
function pureStatement(n){
 if(n.type==='ImportDeclaration')return n.importKind==='type'||n.specifiers.length>0&&n.specifiers.every(s=>s.importKind==='type')
 if(n.type==='ExportNamedDeclaration')return n.exportKind==='type'||(n.declaration?pureStatement(n.declaration):!!n.source&&n.specifiers.every(s=>s.exportKind==='type'))
 if(n.type==='ExportAllDeclaration')return n.exportKind==='type'
 return ['TSTypeAliasDeclaration','TSInterfaceDeclaration','EmptyStatement'].includes(n.type)
}
const rootIdentifier=node=>node?.type==='Identifier'?node.name:node?.type==='TSQualifiedName'?rootIdentifier(node.left):node?.type==='MemberExpression'&&!node.computed?rootIdentifier(node.object):null
function dependencies(decl){
 const names=new Set();let reason=null
 function walk(node,bound=new Set()){
  if(!node||typeof node.type!=='string')return
  if(['TSTypeQuery','TSImportType','TSInferType','TSModuleDeclaration','TSThisType','TSEnumDeclaration'].includes(node.type)){reason??='runtime-query/namespace/infer/this-dependent type';return}
  if(node.computed||node.type==='TSTypeOperator'&&node.operator==='unique'){reason??='computed or nominal unique-symbol type';return}
  const scope=new Set(bound)
  for(const p of node.typeParameters?.params??[])if(p.name)scope.add(p.name)
  if(node.type==='TSMappedType')scope.add(node.typeParameter.name)
  let name
  if(node.type==='TSTypeReference')name=rootIdentifier(node.typeName)
  if(node.type==='TSExpressionWithTypeArguments')name=rootIdentifier(node.expression)
  if(name&&!scope.has(name))names.add(name)
  for(const key of t.VISITOR_KEYS[node.type]??[]){
   const value=node[key]
   if(Array.isArray(value)){for(const child of value)walk(child,scope)}else walk(value,scope)
  }
 }
 walk(decl)
 return {names,reason}
}
function typeContext(p){
 for(let current=p;current.parentPath;current=current.parentPath){
  const parent=current.parentPath,n=parent.node
  if(['ExportSpecifier','ExportNamespaceSpecifier'].includes(n.type))return n.exportKind==='type'||parent.parentPath?.node.exportKind==='type'
  if(n.type.startsWith('TS')){
   if(['TSAsExpression','TSTypeAssertion','TSNonNullExpression','TSSatisfiesExpression','TSInstantiationExpression'].includes(n.type)){if(current.key!=='expression')return true;continue}
   if(['TSEnumDeclaration','TSEnumMember','TSModuleDeclaration','TSModuleBlock','TSParameterProperty','TSImportEqualsDeclaration'].includes(n.type))continue
   return true
  }
 }
 return false
}
function references(ast){
 const found=[]
 traverse(ast,{
  Identifier(p){
   const parent=p.parent,n=p.node
   const tsName=parent.type==='TSTypeReference'&&parent.typeName===n||parent.type==='TSQualifiedName'&&parent.left===n||parent.type==='TSExpressionWithTypeArguments'&&parent.expression===n||parent.type==='TSTypeQuery'&&parent.exprName===n
   if(!tsName&&!p.isReferencedIdentifier())return
   if(['TSTypeAliasDeclaration','TSInterfaceDeclaration'].includes(parent.type)&&parent.id===n)return
   if(parent.type==='TSQualifiedName'&&parent.right===n)return
   found.push({name:n.name,start:n.start,end:n.end,type:typeContext(p)})
  },
  JSXIdentifier(p){if(p.parent.type==='JSXOpeningElement'||p.parent.type==='JSXClosingElement')found.push({name:p.node.name,start:p.node.start,end:p.node.end,type:false})},
 })
 return found
}
function replacement(node){const copy=t.cloneNode(node,true);delete copy.leadingComments;delete copy.trailingComments;return print(copy)}
function importNode(specifiers,source,typeOnly=true){
 const specs=specifiers.map(s=>{const copy=t.cloneNode(s,true);if(copy.type==='ImportSpecifier')copy.importKind='value';return copy})
 const node=t.importDeclaration(specs,t.stringLiteral(source));node.importKind=typeOnly?'type':'value';return node
}
function specifierTo(from,to){let rel=slash(path.relative(path.dirname(from),to)).replace(/\.tsx?$/,'.js').replace(/\.mts$/,'.mjs').replace(/\.cts$/,'.cjs');if(!rel.startsWith('.'))rel='./'+rel;return rel}
function sourceCandidates(s){
 const out=[s]
 if(/\.[cm]?jsx?$/.test(s))for(const ext of ['.ts','.tsx','.mts','.cts'])out.push(s.replace(/\.[cm]?jsx?$/,ext))
 if(!path.posix.extname(s))for(const ext of ['.ts','.tsx','.mts','.cts'])out.push(s+ext,s+'/index'+ext)
 return [...new Set(out)]
}
function localTarget(files,from,spec){
 if(!spec.startsWith('.'))return null
 const base=path.posix.normalize(path.posix.join(path.posix.dirname(from),spec))
 const found=sourceCandidates(base).filter(p=>files.has(p))
 return found.length===1?files.get(found[0]):null
}
function contractName(file){const ext=path.posix.extname(file);return file.slice(0,-ext.length).replace(/\.(?:public|support_public|shared_leaf)$/,'')+'.contract'+(['.mts','.cts'].includes(ext)?ext:'.ts')}
function applyEdits(text,edits){
 const ordered=[...edits].sort((a,b)=>b.start-a.start||b.end-a.end)
 let boundary=text.length+1,result=text
 for(const e of ordered){if(e.start<0||e.end<e.start||e.end>text.length||e.end>boundary)throw Error('Overlapping/invalid source edits');result=result.slice(0,e.start)+e.text+result.slice(e.end);boundary=e.start}
 return result
}
function runtimeSkeleton(record,ast,files){
 const result=[]
 for(const n of ast.program.body){
  if(['TSTypeAliasDeclaration','TSInterfaceDeclaration','TSDeclareFunction','EmptyStatement'].includes(n.type)||n.declare)continue
  if(n.type==='ImportDeclaration'){
   if(n.importKind==='type')continue
   const specs=n.specifiers.filter(s=>s.importKind!=='type')
   if(n.specifiers.length&&!specs.length)continue
   const target=localTarget(files,record.file,n.source.value)
   if(target?.safePure&&specs.length)continue
   result.push(clean({...n,specifiers:specs}));continue
  }
  if(n.type==='ExportAllDeclaration'){
   if(n.exportKind==='type'||localTarget(files,record.file,n.source.value)?.safePure)continue
  }
  if(n.type==='ExportNamedDeclaration'){
   if(n.exportKind==='type'||n.declaration&&['TSTypeAliasDeclaration','TSInterfaceDeclaration'].includes(n.declaration.type))continue
   if(n.source&&localTarget(files,record.file,n.source.value)?.safePure)continue
   const specs=n.specifiers.filter(s=>s.exportKind!=='type'&&(n.source||!record.defs.has(publicName(s.local))))
   if(!n.declaration&&!specs.length)continue
   result.push(clean({...n,specifiers:specs}));continue
  }
  result.push(clean(n))
 }
 return {directives:clean(ast.program.directives),body:result}
}
export function planTypeContracts(root=DEFAULT_ROOT){
 const inventoryErrors=[]
 const model=inventory(path.resolve(root),(...args)=>inventoryErrors.push(args))
 const fatalInventory=inventoryErrors.filter(e=>e[0]!=='DUPLICATE_PACKAGE_NAME')
 if(fatalInventory.length)throw Error('Source inventory is not closed: '+JSON.stringify(fatalInventory.slice(0,10)))
 const ambiguousNames=new Set(inventoryErrors.filter(e=>e[0]==='DUPLICATE_PACKAGE_NAME').map(e=>e[4].name))
 const files=new Map(),skipped=[]
 for(const f of model.files.values())if(f.language==='typescript'){
  let ast;try{ast=parseFile(f.text,f.file)}catch(cause){skipped.push({file:f.file,reason:'parse error: '+cause.message});continue}
  const defs=new Map(),imports=new Map(),valueNames=new Set(),exports=new Map()
  for(const n of ast.program.body){
   const decl=n.type==='ExportNamedDeclaration'?n.declaration:n
   if(['TSTypeAliasDeclaration','TSInterfaceDeclaration'].includes(decl?.type)){
    if(defs.has(decl.id.name)){defs.get(decl.id.name).reason='declaration merging';continue}
    defs.set(decl.id.name,{name:decl.id.name,decl,wrapper:n,public:n.type==='ExportNamedDeclaration',reason:null,deps:[],imports:[]})
    if(n.type==='ExportNamedDeclaration')exports.set(decl.id.name,{local:decl.id.name})
   }else if(decl){for(const name of Object.keys(t.getBindingIdentifiers(decl)))valueNames.add(name)}
   if(n.type==='ImportDeclaration')for(const s of n.specifiers)imports.set(s.local.name,{node:n,spec:s,type:n.importKind==='type'||s.importKind==='type'})
   if(n.type==='ExportNamedDeclaration'&&!n.declaration)for(const s of n.specifiers){
    if(s.type==='ExportSpecifier'){exports.set(publicName(s.exported),{local:publicName(s.local),source:n.source?.value});if(!n.source&&defs.has(publicName(s.local)))defs.get(publicName(s.local)).public=true}
   }
  }
  // Export lists can precede declarations.
  for(const e of exports.values())if(!e.source&&defs.has(e.local))defs.get(e.local).public=true
  const record={...f,ast,defs,imports,exports,valueNames,pure:ast.program.body.every(pureStatement),safePure:false,contract:contractName(f.file),refs:references(ast)}
  for(const d of defs.values()){d.file=record;d.id=record.file+'#'+d.name}
  files.set(f.file,record)
 }
 function pureSafe(file,seen=new Set()){
  if(!file?.pure)return false
  if(seen.has(file.file))return false
  const next=new Set([...seen,file.file])
  for(const n of file.ast.program.body)if(n.source){
   const spec=n.source.value
   if(spec.startsWith('.')){const target=localTarget(files,file.file,spec);if(!target||target.owner.id!==file.owner.id||!pureSafe(target,next))return false}
   else if(model.aliases.has(spec.startsWith('@')?spec.split('/').slice(0,2).join('/'):spec.split('/')[0]))return false
  }
  return true
 }
 for(const f of files.values())f.safePure=pureSafe(f)
 function exported(file,name,seen=new Set()){
  if(!file||seen.has(file.file+'#'+name))return null
  const next=new Set([...seen,file.file+'#'+name]),entry=file.exports.get(name)
  if(entry){
   if(entry.source)return exported(localTarget(files,file.file,entry.source),entry.local,next)
   if(file.defs.has(entry.local))return file.defs.get(entry.local)
   const imp=file.imports.get(entry.local)
   if(imp?.spec.type==='ImportSpecifier')return exported(localTarget(files,file.file,imp.node.source.value),publicName(imp.spec.imported),next)
  }
  const all=file.ast.program.body.filter(n=>n.type==='ExportAllDeclaration'&&n.source).map(n=>exported(localTarget(files,file.file,n.source.value),name,next)).filter(Boolean)
  return [...new Set(all)].length===1?all[0]:null
 }
 const candidates=[]
 for(const f of files.values())if(!f.pure){
  const unavailable=model.files.has(f.contract)||fs.existsSync(path.resolve(model.root,f.contract))
  for(const d of f.defs.values()){
   candidates.push(d)
   if(unavailable)d.reason='destination already exists'
   if(path.posix.basename(f.file).match(/^index\.[cm]?tsx?$/))d.reason='mixed runtime index needs Public ownership design'
   if(!fs.existsSync(path.resolve(model.root,f.owner.directory,'tsconfig.json')))d.reason='owner has no authored tsconfig for no-emit validation'
   if(ambiguousNames.has(f.owner.manifest?.name))d.reason='ambiguous package identity; owner left untouched'
   if(f.valueNames.has(d.name))d.reason='merged type/value binding'
   if(f.text.includes('declare global')||f.ast.program.body.some(n=>n.type==='TSModuleDeclaration'))d.reason='module/global augmentation'
   const info=dependencies(d.decl);d.reason??=info.reason
   for(const name of info.names){
    if(f.defs.has(name)){d.deps.push(f.defs.get(name));continue}
    const imp=f.imports.get(name)
    if(imp){
     if(imp.node.attributes?.length||imp.node.assertions?.length){d.reason??='import attributes';continue}
     const spec=imp.node.source.value
     if(!spec.startsWith('.')){
      const owner=model.aliases.get(spec.startsWith('@')?spec.split('/').slice(0,2).join('/'):spec.split('/')[0])
      if(owner){d.reason??='repository package type requires explicit owner review';continue}
      if(!imp.type){d.reason??='external value import cannot be erased safely';continue}
      d.imports.push({binding:name,source:spec,spec:imp.spec});continue
     }
     const target=localTarget(files,f.file,spec)
     if(!target||target.owner.id!==f.owner.id){d.reason??='unknown/cross-owner local type import';continue}
     if(target.safePure){d.imports.push({binding:name,source:specifierTo(f.contract,target.file),spec:imp.spec});continue}
     if(imp.spec.type!=='ImportSpecifier'){d.reason??='mixed-module namespace/default import';continue}
     const origin=exported(target,publicName(imp.spec.imported))
     if(origin?.file.file===f.file){d.reason??='self/barrel alias requires manual resolution';continue}
     if(!origin||origin.file.owner.id!==f.owner.id||origin.file.pure){d.reason??='type provenance is not a local movable declaration';continue}
     if(!imp.type){d.reason??='mixed-module value import requires manual erasure review';continue}
     d.deps.push(origin);d.imports.push({binding:name,origin,spec:imp.spec});continue
    }
    if(f.valueNames.has(name))d.reason??='type references a local runtime binding'
   }
  }
 }
 function propagate(){let changed=true;while(changed){changed=false;for(const d of candidates)if(!d.reason&&d.deps.some(dep=>dep.reason||dep.file.pure)){d.reason='dependent declaration is not movable';changed=true}}}
 propagate()
 function select(){const selected=new Set();function visit(d){if(d.reason||selected.has(d))return;selected.add(d);for(const dep of d.deps)visit(dep)}for(const d of candidates)if(d.public&&!d.reason)visit(d);return selected}
 let selected=select()
 // Reject file-level cycles, including cycles introduced by co-locating several
 // individually acyclic declarations in the same destination contract.
 let changed=true
 while(changed){
  changed=false;const graph=new Map()
  for(const d of selected){if(!graph.has(d.file.file))graph.set(d.file.file,new Set());for(const dep of d.deps)if(dep.file.file!==d.file.file)graph.get(d.file.file).add(dep.file.file)}
  const state=new Map(),stack=[],cyclic=new Set()
  function dfs(file){state.set(file,1);stack.push(file);for(const next of graph.get(file)??[]){if(!state.has(next))dfs(next);else if(state.get(next)===1)for(const member of stack.slice(stack.indexOf(next)))cyclic.add(member)}stack.pop();state.set(file,2)}
  for(const name of graph.keys())if(!state.has(name))dfs(name)
  for(const d of selected)if(cyclic.has(d.file.file)){d.reason='cross-file contract cycle';changed=true}
  if(changed){propagate();selected=select()}
 }
 const selectedByFile=new Map()
 for(const d of selected){if(!selectedByFile.has(d.file.file))selectedByFile.set(d.file.file,[]);selectedByFile.get(d.file.file).push(d)}
 const changes=[],newRecords=new Map(files),editsByFile=new Map()
 const addEdit=(file,edit)=>{if(!editsByFile.has(file))editsByFile.set(file,[]);editsByFile.get(file).push(edit)}
 for(const [name,defs] of selectedByFile){
  const f=files.get(name),eol=f.text.includes('\r\n')?'\r\n':'\n',groups=new Map()
  for(const d of defs)for(const imp of d.imports){
   const source=imp.origin?specifierTo(f.contract,imp.origin.file.contract):imp.source
   const imported=imp.origin?t.importSpecifier(t.identifier(imp.binding),t.identifier(imp.origin.name)):t.cloneNode(imp.spec,true)
   const key=source+'#'+imp.binding
   if(!groups.has(key))groups.set(key,{source,spec:imported})
  }
  const importGroups=new Map()
  for(const {source,spec} of groups.values()){if(!importGroups.has(source))importGroups.set(source,[]);importGroups.get(source).push(spec)}
  const declarationNodes=defs.sort((a,b)=>a.wrapper.start-b.wrapper.start).map(d=>t.exportNamedDeclaration(t.cloneNode(d.decl,true),[]))
  const text=['/** Declaration-only contract extracted from '+path.posix.basename(name)+'. Runtime APIs remain in their original owner. */',...[...importGroups].map(([source,specs])=>print(importNode(specs,source))),...declarationNodes.map(print)].join('\n\n').replace(/\r?\n/g,eol)+eol
  const ast=parseFile(text,f.contract)
  if(!ast.program.body.every(pureStatement))throw Error('Generated runtime implementation in contract: '+f.contract)
  const generated=ast.program.body.filter(n=>n.type==='ExportNamedDeclaration').map(n=>n.declaration)
  for(let i=0;i<defs.length;i++)if(JSON.stringify(clean(generated[i]))!==JSON.stringify(clean(defs[i].decl)))throw Error('Declaration AST changed: '+defs[i].id)
  changes.push({file:f.contract,owner:f.owner.id,before:null,beforeHash:null,after:text,afterHash:hash(text),reasons:defs.map(d=>'extract '+d.name)})
  newRecords.set(f.contract,{...f,file:f.contract,text,ast,pure:true,safePure:true,defs:new Map(defs.map(d=>[d.name,d]))})
  const ranges=defs.map(d=>[d.wrapper.start,d.wrapper.end])
  const remainingRefs=f.refs.filter(r=>!ranges.some(([start,end])=>r.start>=start&&r.end<=end))
  const localNames=defs.filter(d=>remainingRefs.some(r=>r.name===d.name)).map(d=>d.name)
  for(const d of defs){
   const contractExportText=d.wrapper.type==='ExportNamedDeclaration'?`export type { ${d.name} } from ${JSON.stringify(specifierTo(f.file,f.contract))};`:''
   addEdit(f.file,{start:d.wrapper.start,end:d.wrapper.end,text:contractExportText,reason:'extract '+d.name})
  }
  if(localNames.length){
   const insertion=print(importNode(localNames.map(n=>t.importSpecifier(t.identifier(n),t.identifier(n))),specifierTo(f.file,f.contract)))+eol
   const at=f.ast.program.body.filter(n=>n.type==='ImportDeclaration').at(-1)?.end??f.ast.program.body[0]?.start??f.ast.program.directives.at(-1)?.end??f.ast.program.interpreter?.end??(f.text.charCodeAt(0)===0xfeff?1:0)
   addEdit(f.file,{start:at,end:at,text:(at>1?eol:'')+insertion,reason:'consume own declaration contract'})
  }
 }
 let redirected=0,explicitTypes=0
 for(const f of files.values()){
  const selectedHere=selectedByFile.get(f.file)??[],ranges=selectedHere.map(d=>[d.wrapper.start,d.wrapper.end])
  const outside=f.refs.filter(r=>!ranges.some(([start,end])=>r.start>=start&&r.end<=end))
  for(const n of f.ast.program.body){
   if(n.type==='ImportDeclaration'){
    if(path.posix.basename(f.file).match(/^index\.[cm]?tsx?$/)&&!f.pure)continue
    if(n.attributes?.length||n.assertions?.length||!n.specifiers.length)continue
    const target=localTarget(files,f.file,n.source.value),groups=new Map(),remaining=[]
    for(const s of n.specifiers){
     const uses=outside.filter(r=>r.name===s.local.name),wasType=n.importKind==='type'||s.importKind==='type'
     // Removing an explicit type-only binding is safe even if its declaration moved.
     if(wasType&&!uses.length&&selectedHere.length)continue
     const origin=target&&s.type==='ImportSpecifier'?exported(target,publicName(s.imported)):null
     const destination=origin&&selected.has(origin)&&origin.file.owner.id===f.owner.id?origin.file.contract:null
     if(wasType&&destination){const source=specifierTo(f.file,destination);if(!groups.has(source))groups.set(source,[]);groups.get(source).push(t.importSpecifier(t.identifier(s.local.name),t.identifier(origin.name)));redirected++;continue}
     if(!wasType&&target?.safePure&&uses.length&&uses.every(r=>r.type)){
      const source=n.source.value;if(!groups.has(source))groups.set(source,[]);groups.get(source).push(s);explicitTypes++;continue
     }
     remaining.push(s)
    }
    if(groups.size||remaining.length!==n.specifiers.length){
     const parts=[]
     if(remaining.length){const copy=t.cloneNode(n,true);copy.specifiers=remaining.map(s=>t.cloneNode(s,true));parts.push(replacement(copy))}
     for(const [source,specs] of groups)parts.push(print(importNode(specs,source)))
     addEdit(f.file,{start:n.start,end:n.end,text:parts.join('\n'),reason:'type-only import routing/cleanup'})
    }
   }
   if(n.type==='ExportAllDeclaration'&&n.exportKind!=='type'&&localTarget(files,f.file,n.source.value)?.safePure){
    const copy=t.cloneNode(n,true);copy.exportKind='type';addEdit(f.file,{start:n.start,end:n.end,text:replacement(copy),reason:'explicit type-only export star'});explicitTypes++
   }
   if(n.type==='ExportNamedDeclaration'&&!n.declaration&&n.specifiers.length){
    const target=n.source?localTarget(files,f.file,n.source.value):null,groups=new Map(),remaining=[]
    for(const s of n.specifiers){
     if(s.type!=='ExportSpecifier'){remaining.push(s);continue}
     const wasType=n.exportKind==='type'||s.exportKind==='type'
     const origin=target?exported(target,publicName(s.local)):f.defs.get(publicName(s.local))
     if(wasType&&origin&&selected.has(origin)&&target&&origin.file.owner.id===f.owner.id){const source=specifierTo(f.file,origin.file.contract);if(!groups.has(source))groups.set(source,[]);groups.get(source).push(t.exportSpecifier(t.identifier(origin.name),t.cloneNode(s.exported,true)));redirected++;continue}
     const copy=t.cloneNode(s,true)
     if(!wasType&&(!n.source&&f.defs.has(publicName(s.local))&&!f.valueNames.has(publicName(s.local))||target?.safePure)){copy.exportKind='type';explicitTypes++}
     remaining.push(copy)
    }
    if(groups.size||JSON.stringify(clean(remaining))!==JSON.stringify(clean(n.specifiers))){
     const parts=[]
     if(remaining.length){const copy=t.cloneNode(n,true);copy.specifiers=remaining;parts.push(replacement(copy))}
     for(const [source,specs] of groups){const copy=t.exportNamedDeclaration(null,specs,t.stringLiteral(source));copy.exportKind='type';parts.push(print(copy))}
     addEdit(f.file,{start:n.start,end:n.end,text:parts.join('\n'),reason:'type-only export routing'})
    }
   }
  }
 }
 for(const [name,edits] of editsByFile){
  const f=files.get(name),after=applyEdits(f.text,edits),ast=parseFile(after,name)
  if(after===f.text)continue
  if(JSON.stringify(runtimeSkeleton(f,f.ast,newRecords))!==JSON.stringify(runtimeSkeleton(f,ast,newRecords)))throw Error('Runtime AST changed: '+name)
  changes.push({file:name,owner:f.owner.id,before:f.text,beforeHash:hash(f.text),after,afterHash:hash(after),reasons:[...new Set(edits.map(e=>e.reason))]})
 }
 for(const d of candidates)if(d.public&&d.reason)skipped.push({file:d.file.file,name:d.name,reason:d.reason})
 const guards=Object.fromEntries([...files].map(([name,f])=>[name,hash(f.text)]))
 for(const owner of model.owners.values())if(owner.manifest){const name=path.posix.join(owner.directory,'package.json');guards[name]=hash(fs.readFileSync(path.resolve(model.root,name),'utf8'))}
 return {schemaVersion:1,root:model.root,kind:'type-contract-source-codemod',summary:{scanned:files.size,changedFiles:changes.length,newContracts:selectedByFile.size,movedDeclarations:selected.size,redirectedTypeBindings:redirected,explicitTypeBindings:explicitTypes,owners:[...new Set(changes.map(c=>c.owner))]},guards,changes,skipped}
}
function checked(root,name){const full=path.resolve(root,name);if(!within(root,full)||exclusion(name))throw Error('Refusing write outside authored source: '+name);return full}
export function applyTypePlan(plan){
 if(plan.schemaVersion!==1||plan.kind!=='type-contract-source-codemod')throw Error('Unknown codemod plan')
 const root=path.resolve(plan.root)
 for(const [name,expected] of Object.entries(plan.guards)){const file=checked(root,name);if(hash(fs.readFileSync(file,'utf8'))!==expected)throw Error('Source/manifest changed since plan: '+name)}
 for(const change of plan.changes){const file=checked(root,change.file);if(change.before===null?fs.existsSync(file):!fs.existsSync(file)||hash(fs.readFileSync(file,'utf8'))!==change.beforeHash)throw Error('Target changed since plan: '+change.file);if(hash(change.after)!==change.afterHash)throw Error('Plan content hash mismatch: '+change.file)}
 const completed=[]
 try{
  for(const change of plan.changes){
   const file=checked(root,change.file),temporary=file+'.source-contract-'+process.pid+'.tmp'
   fs.writeFileSync(temporary,change.after,{encoding:'utf8',flag:'wx'})
   try{fs.renameSync(temporary,file)}finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary)}
   completed.push(change.file)
  }
 }catch(cause){cause.message+='; completed source files: '+JSON.stringify(completed)+'; originals remain in the plan, no broad reset attempted';throw cause}
 return {changedFiles:completed.length,files:completed}
}
export function undoTypePlan(plan){
 const root=path.resolve(plan.root)
 for(const c of plan.changes)if(!fs.existsSync(checked(root,c.file))||hash(fs.readFileSync(checked(root,c.file),'utf8'))!==c.afterHash)throw Error('Refusing to overwrite post-apply edits: '+c.file)
 for(const c of [...plan.changes].reverse()){
  const file=checked(root,c.file)
  if(c.before===null)fs.unlinkSync(file)
  else fs.writeFileSync(file,c.before,'utf8')
 }
 return {restoredFiles:plan.changes.length}
}
export function main(args=process.argv.slice(2)){
 let root=DEFAULT_ROOT,planPath=null,apply=null,undo=null
 for(let i=0;i<args.length;i++){
  if(args[i]==='--root'&&args[i+1])root=path.resolve(args[++i])
  else if(args[i]==='--plan'&&args[i+1])planPath=path.resolve(args[++i])
  else if(args[i]==='--apply'&&args[i+1])apply=path.resolve(args[++i])
  else if(args[i]==='--undo'&&args[i+1])undo=path.resolve(args[++i])
  else throw Error('Usage: type_contract_codemod.mjs [--root DIR] --plan FILE | --apply FILE')
 }
 if([apply,planPath,undo].filter(Boolean).length!==1)throw Error('Choose exactly one of --plan, --apply or --undo')
 if(undo)console.log(JSON.stringify(undoTypePlan(JSON.parse(fs.readFileSync(undo,'utf8'))),null,2))
 else if(apply)console.log(JSON.stringify(applyTypePlan(JSON.parse(fs.readFileSync(apply,'utf8'))),null,2))
 else{const plan=planTypeContracts(root);if(!within(root,planPath))throw Error('Plan must stay within the workspace');fs.mkdirSync(path.dirname(planPath),{recursive:true});fs.writeFileSync(planPath,JSON.stringify(plan,null,2),{flag:'wx'});console.log(JSON.stringify({plan:planPath,...plan.summary,skippedDeclarations:plan.skipped.length},null,2))}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))try{main()}catch(cause){console.error(cause);process.exitCode=1}
