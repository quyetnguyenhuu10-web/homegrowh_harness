import {createRequire} from 'node:module'
const requireParser=createRequire(import.meta.url)
let parse
import {location} from './source_inventory.mjs'

const staticString=node=>node?.type==='StringLiteral'?node.value:node?.type==='TemplateLiteral'&&node.expressions.length===0?node.quasis.map(q=>q.value.cooked??q.value.raw).join(''):null
// The plugin manifest loader necessarily resolves new modules at runtime.
// This is ONE reviewed boundary, not a general exception for import(expr).
// Require the exact owned file, enclosing operation, awaited module binding,
// and pathToFileURL(entryPath).href expression; changed/new loaders fail closed.
function approvedManifestPluginImport(file,source,ancestors){
 if(file.file!=='package/plugin/src/loader/registry.ts')return false
 if(source?.type!=='MemberExpression'||source.computed||source.property?.name!=='href')return false
 const call=source.object
 if(call?.type!=='CallExpression'||call.callee?.type!=='Identifier'||call.callee.name!=='pathToFileURL'||call.arguments.length!==1||call.arguments[0]?.type!=='Identifier'||call.arguments[0].name!=='entryPath')return false
 const awaitNode=ancestors.at(-1),binding=ancestors.at(-2)
 if(awaitNode?.type!=='AwaitExpression'||binding?.type!=='VariableDeclarator'||binding.id?.type!=='Identifier'||binding.id.name!=='module'||binding.init!==awaitNode)return false
 return ancestors.some(n=>n.type==='FunctionDeclaration'&&n.id?.name==='loadPlugin')
}
function pureType(node){
 if(!node)return true
 if(node.type==='VariableDeclaration'&&node.declare===true)return node.declarations.every(d=>d.init===null)
 if(node.type==='TSModuleDeclaration')return node.declare===true&&(node.body?.type==='TSModuleBlock'?node.body.body.every(pureType):pureType(node.body))
 if(node.type==='ExportNamedDeclaration')return node.exportKind==='type'||(node.declaration?pureType(node.declaration):!!node.source&&node.specifiers.every(s=>s.exportKind==='type'))
 if(node.type==='ExportAllDeclaration')return node.exportKind==='type'
 if(node.type==='ImportDeclaration')return node.importKind==='type'||node.specifiers.length>0&&node.specifiers.every(s=>s.importKind==='type')
 return ['TSInterfaceDeclaration','TSTypeAliasDeclaration','TSDeclareFunction','TSImportEqualsDeclaration','EmptyStatement'].includes(node.type)&&node.type!=='TSImportEqualsDeclaration'||node.declare===true
}
export function parseTypeScript(file,add){
 if(!parse)parse=requireParser('@babel/parser').parse
 let ast
 try{ast=parse(file.text,{sourceType:'unambiguous',plugins:['typescript',...(file.ext==='.tsx'||file.ext==='.jsx'?['jsx']:[]),'importAttributes'],createImportExpressions:true,errorRecovery:false})}
 catch(cause){add('TS_PARSE_ERROR',file.file,cause.loc?.line??1,'Source cannot be fully parsed',{cause:{message:cause.message,code:cause.code,reasonCode:cause.reasonCode}});return}
 file.commentText=(ast.comments??[]).map(comment=>comment.value).join('\n')
 file.pureTypes=ast.program.body.every(pureType)
 file.facadeOnly=ast.program.body.every(n=>['ImportDeclaration','ExportAllDeclaration','EmptyStatement'].includes(n.type)||n.type==='ExportNamedDeclaration'&&!n.declaration)
 const refs=[],importAliases=new Map(),requireNames=new Set(['require']),loaderNames=new Set(['eval','Function']),opaqueNames=new Set()
 const parentStack=[]
 let acceptedManifestImport=false
 const ref=(node,kind,typeOnly=false)=>{
  const specifier=staticString(node)
  if(specifier===null){
   if(kind==='dynamic-import'&&!acceptedManifestImport&&approvedManifestPluginImport(file,node,parentStack)){
    acceptedManifestImport=true
    file.approvedExceptions=[{rule:'TS_DYNAMIC_DEPENDENCY',line:node.loc?.start.line??1,kind,reason:'Validated plugin manifest entry loaded by PluginRegistry.loadPlugin'}]
    return
   }
   add('TS_DYNAMIC_DEPENDENCY',file.file,node?.loc?.start.line??1,'Computed module dependency cannot be checked soundly',{kind});return
  }
  refs.push({specifier,kind,typeOnly,line:node.loc?.start.line??1,column:node.loc?.start.column+1||1})
 }
 // Imports are analyzed regardless of type-only status; no type-only bypass of
 // a runtime Public/support implementation is permitted by the role matrix.
 for(const node of ast.program.body){
  if(node.type==='ImportDeclaration')for(const spec of node.specifiers){
   const imported=spec.imported?.name??spec.imported?.value??(spec.type==='ImportNamespaceSpecifier'?'*':'default')
   importAliases.set(spec.local.name,{module:node.source.value,imported})
   if(node.source.value==='node:module'||node.source.value==='module')if(imported==='createRequire'||imported==='*')opaqueNames.add(spec.local.name)
  }
 }
 function visit(node){
  if(!node||typeof node.type!=='string')return
  const line=node.loc?.start.line??1
  if(['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type)&&node.source){
   const specs=node.specifiers??[]
   const typeOnly=node.importKind==='type'||node.exportKind==='type'||specs.length>0&&specs.every(s=>s.importKind==='type'||s.exportKind==='type')
   ref(node.source,node.type.startsWith('Export')?'re-export':'import',typeOnly)
  }
  if(node.type==='TSImportType')ref(node.argument??node.options,'import-type',true)
  if(node.type==='TSImportEqualsDeclaration'&&node.moduleReference.type==='TSExternalModuleReference')ref(node.moduleReference.expression,'import-equals',node.importKind==='type')
  if(node.type==='ImportExpression')ref(node.source,'dynamic-import')
  if(node.type==='CallExpression'||node.type==='OptionalCallExpression'||node.type==='NewExpression'){
   const callee=node.callee
   const member=callee?.type==='MemberExpression'||callee?.type==='OptionalMemberExpression'
     ? callee.computed?staticString(callee.property):callee.property?.name:null
   const receiver=member!==null?callee.object:null
    const discoveryReceiver=receiver?.type==='Identifier'&&requireNames.has(receiver.name)
      ||receiver?.type==='MetaProperty'&&receiver.meta?.name==='import'&&receiver.property?.name==='meta'
    if(['createRequire','getBuiltinModule','_compile','_load'].includes(member)
      ||['context','glob'].includes(member)&&discoveryReceiver)
      add('TS_OPAQUE_MODULE_LOADER',file.file,line,'Runtime loader/module discovery has no statically closed source graph',{member})
   if(['eval','Function'].includes(member))add('TS_EVAL_CODE',file.file,line,'Computed/global code evaluation cannot establish a source boundary',{member})
   if(callee?.type==='MemberExpression'&&callee.computed&&member==='require')ref(node.arguments[0],'computed-require')
   const imported=callee?.type==='Identifier'?importAliases.get(callee.name):null
   const worker=node.type==='NewExpression'&&callee?.type==='Identifier'&&(['Worker','SharedWorker'].includes(callee.name)||imported?.imported==='Worker')
   const fork=imported&&['node:child_process','child_process'].includes(imported.module)&&imported.imported==='fork'
   if((worker||fork)&&node.arguments[0]?.type!=='NewExpression')ref(node.arguments[0],worker?'worker-entry':'fork-entry')
   if(callee?.type==='Import')ref(node.arguments[0],'dynamic-import')
   if(callee?.type==='Identifier'&&requireNames.has(callee.name))ref(node.arguments[0],'require')
   if(callee?.type==='MemberExpression'&&!callee.computed&&['require','resolve'].includes(callee.property.name)){
    if(callee.property.name==='require'||requireNames.has(callee.object.name))ref(node.arguments[0],'require-member')
   }
   const opaque=callee?.type==='Identifier'&&opaqueNames.has(callee.name)||callee?.type==='MemberExpression'&&opaqueNames.has(callee.object?.name)
   if(opaque)add('TS_OPAQUE_MODULE_LOADER',file.file,line,'createRequire/aliased loader obscures source edges; use statically declared imports')
   if(callee?.type==='Identifier'&&loaderNames.has(callee.name))add('TS_EVAL_CODE',file.file,line,'eval/Function prevents exhaustive source-boundary analysis')
   if(node.type==='NewExpression'&&callee?.type==='Identifier'&&callee.name==='URL'&&node.arguments[1]?.type==='MemberExpression'&&node.arguments[1].object?.type==='MetaProperty'){
    const spec=staticString(node.arguments[0]);if(spec!==null&&/\.(?:[cm]?[jt]sx?|c(?:pp|xx|c)?|h)$/i.test(spec))ref(node.arguments[0],'module-url')
   }
  }
  if(node.type==='VariableDeclarator'&&node.id.type==='Identifier'){
   if(node.init?.type==='Identifier'&&requireNames.has(node.init.name))requireNames.add(node.id.name)
   if(node.init?.type==='CallExpression'&&opaqueNames.has(node.init.callee?.name))requireNames.add(node.id.name)
   if(node.init?.type==='Identifier'&&loaderNames.has(node.init.name))loaderNames.add(node.id.name)
  }
  // Referencing a loader as a value (aliases, callbacks, destructuring, computed
  // member access) is opaque even if it is not immediately called here.
  if(node.type==='Identifier'&&['require','eval','Function'].includes(node.name)&&!parentStack.some(n=>['TSTypeReference','TSTypeQuery','TSFunctionType','TSInterfaceDeclaration','TSTypeAliasDeclaration'].includes(n.type))){
   const parent=parentStack.at(-1)
    const dataProperty=(['MemberExpression','OptionalMemberExpression'].includes(parent?.type)&&!parent.computed&&parent.property===node)||(['ObjectProperty','ObjectMethod','ClassMethod','ClassProperty'].includes(parent?.type)&&!parent.computed&&!parent.shorthand&&parent.key===node)
   if(!dataProperty&&parent?.type!=='ImportSpecifier'&&parent?.type!=='ImportDefaultSpecifier'&&!(parent?.callee===node)&&!(parent?.type==='MemberExpression'&&parent.object===node&&parent.property?.name==='resolve'))
    add('TS_LOADER_ESCAPE',file.file,line,'Module/code loader used as a value; dependency graph is not closed',{name:node.name})
  }
  // Property names alone are not loader references. Global/module loader
   // values remain opaque, including computed string member spellings.
   if(node.type==='MemberExpression'||node.type==='OptionalMemberExpression'){
    const member=node.computed?staticString(node.property):node.property?.name
    const parent=parentStack.at(-1),called=parent?.callee===node
    if(!called&&['globalThis','global','window','self','module'].includes(node.object?.name)&&['require','eval','Function'].includes(member))
     add('TS_LOADER_ESCAPE',file.file,line,'Global module/code loader escaped as a member value',{name:member})
   }
   parentStack.push(node)
  for(const [key,value] of Object.entries(node)){
   if(['loc','comments','tokens','extra','errors','leadingComments','trailingComments','innerComments'].includes(key))continue
   if(Array.isArray(value)){for(const child of value)if(child&&typeof child.type==='string')visit(child)}
   else if(value&&typeof value.type==='string')visit(value)
  }
  parentStack.pop()
 }
 visit(ast.program)
 file.references=refs
 file.astBodyKinds=ast.program.body.map(n=>n.type)
 if(file.language==='javascript')add('JS_IN_TYPESCRIPT_SOURCE',file.file,1,'Runtime JavaScript in src/ must not bypass TypeScript source-boundary enforcement')
 // Suppression directives cannot turn an uncheckable dependency into a pass.
 for(const comment of ast.comments??[])for(const m of comment.value.matchAll(/@ts-(?:nocheck|ignore)|(?:source[-_]boundar(?:y|ies)|architecture)[-_: ]+(?:disable|ignore|skip)/g))add('SOURCE_SUPPRESSION',file.file,location(file.text,(comment.start??0)+m.index).line,'Source-level suppression is not permitted in the strict gate',{directive:m[0]})
}
