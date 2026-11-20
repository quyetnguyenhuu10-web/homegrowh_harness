import {location} from './source_inventory.mjs'

/** Translation-phase splices are removed before comment/directive recognition.
 * Offsets remain mapped to authored source (including CRLF/multiline includes). */
export function cppLex(text){
 let logical='',offsets=[];const issues=[],commentTexts=[]
 for(let i=0;i<text.length;i++){
  if(text[i]==='\\'&&(text[i+1]==='\n'||text[i+1]==='\r'&&text[i+2]==='\n')){i+=text[i+1]==='\r'?2:1;continue}
  logical+=text[i];offsets.push(i)
 }
 const comments=logical.split(''),code=logical.split('')
 const blank=(array,start,end)=>{for(let k=start;k<end;k++)if(array[k]!=='\n'&&array[k]!=='\r')array[k]=' '}
 for(let i=0;i<logical.length;){
  if(logical.startsWith('//',i)){let end=logical.indexOf('\n',i);if(end<0)end=logical.length;commentTexts.push(logical.slice(i+2,end));blank(comments,i,end);blank(code,i,end);i=end;continue}
  if(logical.startsWith('/*',i)){let end=logical.indexOf('*/',i+2);if(end<0)issues.push({offset:i,message:'Unterminated block comment'});end=end<0?logical.length:end+2;commentTexts.push(logical.slice(i+2,end-2));blank(comments,i,end);blank(code,i,end);i=end;continue}
  const raw=/[RuUL]/.test(logical[i])?logical.slice(i,i+25).match(/^(?:u8|u|U|L)?R"([^ ()\\\t\r\n]{0,16})\(/):null
  if(raw){const closing=')'+raw[1]+'"';let end=logical.indexOf(closing,i+raw[0].length);if(end<0)issues.push({offset:i,message:'Unterminated raw string'});end=end<0?logical.length:end+closing.length;blank(comments,i,end);blank(code,i,end);i=end;continue}
  if(logical[i]==='"'||logical[i]==="'"){
   const quote=logical[i];let end=i+1
   // Apostrophes between digits are C++ digit separators, not character literals.
   if(quote==="'"&&/\b(?:0[xX][0-9a-fA-F']+|\d[0-9eEfFaAbBcCdD'.+-]*)$/.test(logical.slice(Math.max(0,i-64),i))&&/[0-9a-fA-F]/.test(logical[i+1]??'')){i++;continue}
   for(;end<logical.length;end++){if(logical[end]==='\\'){end++;continue}if(logical[end]===quote){end++;break}}
   if(end>logical.length||logical[end-1]!==quote)issues.push({offset:i,message:'Unterminated string/character literal'})
   blank(code,i,end);i=end;continue
  }
  i++
 }
 const commentFree=comments.join(''),codeOnly=code.join('')
 return {commentFree,code:codeOnly,issues,commentTexts,offset:index=>offsets[index]??text.length}
}
export function parseCpp(file,add){
 const lex=cppLex(file.text),refs=[]
 file.commentText=lex.commentTexts.join('\n')
 for(const issue of lex.issues)add('CPP_LEX_ERROR',file.file,location(file.text,lex.offset(issue.offset)).line,issue.message)
 for(const match of lex.commentFree.matchAll(/^\s*#\s*(include_next|include|import|embed)\b([^\n]*)/gm)){
  const at=location(file.text,lex.offset(match.index+match[0].indexOf('#'))),tail=match[2].trim()
  const literal=tail.match(/^(?:"([^"\r\n]+)"|<([^>\r\n]+)>)\s*$/)
  if(match[1]!=='include')add('CPP_UNSUPPORTED_INCLUDE_DIRECTIVE',file.file,at.line,'Nonstandard include/import directive is not a safe boundary',{directive:match[1]})
  if(!literal){add('CPP_COMPUTED_INCLUDE',file.file,at.line,'Macro/computed include prevents exhaustive dependency resolution',{directive:match[0].trim()});continue}
  refs.push({specifier:literal[1]??literal[2],kind:'include',quoted:literal[1]!==undefined,typeOnly:false,...at})
 }
 for(const match of lex.commentFree.matchAll(/^[\t ]*(?:export[\t ]+)?import[\t ]+([^;\r\n]+);/gm)){
  const spec=match[1].trim(),line=location(file.text,lex.offset(match.index)).line
  if(spec==='std'||spec==='std.compat')continue
  const header=spec.match(/^(?:"([^"]+)"|<([^>]+)>)$/)
  if(header)refs.push({specifier:header[1]??header[2],kind:'include',quoted:header[1]!==undefined,typeOnly:false,line,column:1})
  else add('CPP_NAMED_MODULE_UNRESOLVED',file.file,line,'Named C++ module/partition needs a provable authored module identity; no build-artifact fallback',{specifier:spec})
 }
 const withoutDirectives=lex.code.replace(/^\s*#[^\n]*/gm,m=>m.replace(/[^\r\n]/g,' '))
 const tokens=[...withoutDirectives.matchAll(/[A-Za-z_]\w*|::|->|&&|\[\[|\]\]|[^\s]/g)].map(m=>({value:m[0],offset:lex.offset(m.index)}))
 const matches=new Map(),stack=[]
 for(let i=0;i<tokens.length;i++){
  const value=tokens[i].value
  if(['(','{','['].includes(value))stack.push(i)
  else if([')','}',']'].includes(value)){
   const opening={')':'(','}':'{',']':'['}[value]
   if(tokens[stack.at(-1)]?.value===opening){const start=stack.pop();matches.set(start,i);matches.set(i,start)}
  }
 }
 const definitions=[],declarations=[],references=[],namespaceAliases=new Map(),usingNamespaces=[]
 const namespaceAt=new Array(tokens.length),insideFunction=new Array(tokens.length),scopes=[]
 const ns=()=>scopes.filter(s=>s.kind==='namespace').flatMap(s=>s.names).join('::')
 const currentFunction=()=>scopes.some(s=>s.kind==='function')
 const identifier=value=>/^[A-Za-z_]\w*$/.test(value??'')
 const keywords=new Set(['if','while','for','switch','catch','sizeof','alignof','decltype','noexcept','static_assert','requires','return','throw','new','delete','defined','typeid','__declspec','__attribute__'])
 const declarationPositions=new Set(),functionBodies=new Set()
 for(let i=0;i<tokens.length;i++){
  const t=tokens[i],value=t.value
  namespaceAt[i]=ns();insideFunction[i]=currentFunction()
  if(value==='namespace'){
   let j=i+1,names=[]
   while(identifier(tokens[j]?.value)||tokens[j]?.value==='::'){if(tokens[j].value!=='::')names.push(tokens[j].value);j++}
   if(tokens[j]?.value==='='){
    let k=j+1,target=[];while(identifier(tokens[k]?.value)||tokens[k]?.value==='::'){target.push(tokens[k++].value)}
    namespaceAliases.set(names.join('::'),target.join(''))
   }
   if(tokens[j]?.value==='{')tokens[j].namespaceNames=names.length?names:['@anonymous:'+file.unit]
  }
  if(value==='using'&&tokens[i+1]?.value==='namespace'){
   let j=i+2,target=[];while(identifier(tokens[j]?.value)||tokens[j]?.value==='::')target.push(tokens[j++].value)
   usingNamespaces.push(target.join(''))
  }
  if(value==='{' ){
   let kind='block',names=[]
   if(t.namespaceNames){kind='namespace';names=t.namespaceNames}
   else if(functionBodies.has(i))kind='function'
   else {
     let start=i-1;while(start>=0&&![';','{','}'].includes(tokens[start].value))start--
     const prefix=tokens.slice(start+1,i)
     const typeIndex=prefix.findLastIndex(v=>['class','struct','union','enum'].includes(v.value))
     if(typeIndex>=0){kind='class';if(identifier(prefix[typeIndex+1]?.value))names=[prefix[typeIndex+1].value]}
    }
   scopes.push({kind,names});continue
  }
  if(value==='}'){scopes.pop();continue}
  if(value!=='('||!identifier(tokens[i-1]?.value)||keywords.has(tokens[i-1].value))continue
  const close=matches.get(i);if(close===undefined){add('CPP_UNBALANCED_SOURCE',file.file,location(file.text,t.offset).line,'Unbalanced parameter list prevents source analysis');continue}
  let nameStart=i-1
  while(tokens[nameStart-1]?.value==='::'&&identifier(tokens[nameStart-2]?.value))nameStart-=2
  const name=tokens.slice(nameStart,i).map(v=>v.value).join('')
  if(['.','->'].includes(tokens[nameStart-1]?.value))continue
  let j=close+1
  while(['const','noexcept','override','final','&','&&','constexpr','volatile'].includes(tokens[j]?.value)){
   j++;if(tokens[j]?.value==='('){j=(matches.get(j)??j)+1}
  }
  // Trailing-return definitions. Do not traverse past a statement/block boundary.
  if(tokens[j]?.value==='-'&&tokens[j+1]?.value==='>'){j+=2;while(j<tokens.length&&!['{',';'].includes(tokens[j].value))j++}
  const outsideBody=!currentFunction()&&!scopes.some(s=>s.kind==='class')
  // Member and friend prototypes are declarations, not calls into their
  // out-of-line definitions. Keep scanning initializers and method bodies:
  // only a declaration ending in ';' at class scope qualifies here.
  const classDeclaration=scopes.some(s=>s.kind==='class')&&!scopes.some(s=>s.kind==='block')&&tokens[j]?.value===';'
  if((outsideBody||classDeclaration)&&['{',';'].includes(tokens[j]?.value)){
   let boundary=nameStart-1;while(boundary>=0&&![';','{','}'].includes(tokens[boundary].value))boundary--
   const prefix=tokens.slice(boundary+1,nameStart)
   const typed=!prefix.some(p=>['=',':'].includes(p.value))&&prefix.some(p=>identifier(p.value)&&!['return','throw','using','namespace'].includes(p.value))
   if(classDeclaration&&!prefix.some(p=>p.value==='=')){
    // Non-friend members are declared on the class type, not free functions.
    // Indexing their names as free declarations turns ordinary type uses (and
    // platform-specific constructors) into spurious symbol dependencies.
    declarationPositions.add(nameStart)
    if(prefix.some(p=>p.value==='static')){
      // Static members retain their class-qualified source identity. They are
      // neither namespace functions nor undeclared implementation bypasses.
      const classes=scopes.filter(s=>s.kind==='class').flatMap(s=>s.names)
      if(classes.length){
       const explicit=[ns(),...classes,name].filter(Boolean).join('::')
       declarations.push({name:explicit,short:tokens[i-1].value,file:file.file,unit:file.unit,owner:file.owner.id,index:nameStart,line:location(file.text,tokens[nameStart].offset).line,namespace:ns()})
      }
     }
     if(!prefix.some(p=>p.value==='friend'))continue
   }
   if(tokens[nameStart-1]?.value==='~'){
    // A destructor definition has no free-function return type; the apparent
    // prefix is the qualified class name, not evidence of a free function.
    declarationPositions.add(nameStart)
    if(tokens[j].value==='{')functionBodies.add(j)
    continue
   }
   if(typed){
    const explicit=tokens[nameStart-1]?.value==='::'||!ns()||name.startsWith(ns()+'::')?name:ns()+'::'+name
    const symbol={name:explicit,short:tokens[i-1].value,file:file.file,unit:file.unit,owner:file.owner.id,index:nameStart,line:location(file.text,tokens[nameStart].offset).line,namespace:ns()}
    if(tokens[j].value==='{'){definitions.push(symbol);functionBodies.add(j)}else declarations.push(symbol)
    declarationPositions.add(nameStart);continue
   }
  }
 }
 // Calls AND function-value/address references are indexed, so a forward
 // declaration + alias/function pointer is not an automatic escape hatch.
 for(let i=0;i<tokens.length;i++){
  if(!identifier(tokens[i].value)||keywords.has(tokens[i].value)||tokens[i-1]?.value==='::'||['.','->'].includes(tokens[i-1]?.value))continue
  let j=i+1
  while(tokens[j]?.value==='::'&&identifier(tokens[j+1]?.value))j+=2
  let name=tokens.slice(i,j).map(v=>v.value).join('')
  for(const [alias,target] of namespaceAliases)if(name.startsWith(alias+'::'))name=target+name.slice(alias.length)
  if(!declarationPositions.has(i))references.push({name,short:tokens[j-1].value,line:location(file.text,tokens[i].offset).line,namespace:namespaceAt[i],usingNamespaces,insideFunction:insideFunction[i],qualified:j>i+1,call:tokens[j]?.value==='(',address:tokens[i-1]?.value==='&'})
  i=j-1
 }
 file.references=refs;file.cpp={definitions,declarations,references,code:withoutDirectives}
}

export function cppSymbolEdges(model,add){
 const byName=new Map(),byShort=new Map()
 for(const file of model.files.values())for(const def of file.cpp?.definitions??[]){
  if(!byName.has(def.name))byName.set(def.name,[]);byName.get(def.name).push(def)
  if(!byShort.has(def.short))byShort.set(def.short,[]);byShort.get(def.short).push(def)
 }
 for(const file of model.files.values()){
  if(!file.cpp)continue
  const ownNames=new Set([...file.cpp.definitions,...file.cpp.declarations].map(s=>s.name))
  const reachable=new Set([file.file]),pending=[file.file]
  for(let i=0;i<pending.length;i++)for(const edge of model.files.get(pending[i])?.edges??[])if(edge.kind==='include'&&edge.target&&!reachable.has(edge.target)){reachable.add(edge.target);pending.push(edge.target)}
  const knownUnits=new Set([...reachable].map(p=>model.files.get(p)?.unit))
  const declared=new Map()
  for(const p of reachable)for(const declaration of model.files.get(p)?.cpp?.declarations??[]){if(!declared.has(declaration.name))declared.set(declaration.name,[]);declared.get(declaration.name).push(model.files.get(p))}
  for(const ref of file.cpp.references){
   // A plain data identifier is not evidence of a function reference. Accept
   // function-value decay only when a matching declaration is actually visible.
   if(!ref.call&&!ref.address&&!ref.qualified&&![...ownNames,...declared.keys()].some(n=>n===ref.name||n.endsWith('::'+ref.name)))continue
   let candidates=[]
   const namespaces=(ref.namespace??'').split('::').filter(Boolean)
   for(let n=namespaces.length;n>=0;n--){const key=[...namespaces.slice(0,n),ref.name].join('::');const found=byName.get(key);if(found?.length){candidates=found;break}}
   if(!ref.qualified){
    if(!candidates.length)for(const prefix of ref.usingNamespaces)candidates.push(...(byName.get(prefix+'::'+ref.name)??[]))
    // A matching forward declaration is stronger evidence than a global short-name guess.
    if(!candidates.length&&[...ownNames].some(n=>n===ref.name||n.endsWith('::'+ref.name)))candidates=byShort.get(ref.short)??[]
   }
   candidates=candidates.filter(d=>!d.name.includes('@anonymous:')||d.unit===file.unit)
   const local=candidates.filter(d=>d.unit===file.unit);if(local.length)continue
   const sameOwner=candidates.filter(d=>d.owner===file.owner.id)
   if(sameOwner.length)candidates=sameOwner
   if(!candidates.length)continue
   const contract=candidates.flatMap(d=>(declared.get(d.name)??[]).filter(f=>f.role==='contract'&&f.owner.id===d.owner))[0]
   if(contract&&candidates.every(d=>d.owner!==file.owner.id)){
    file.edges.push({kind:'symbol-reference',analysis:'conservative-lexical-symbol-index',specifier:ref.name,target:contract.file,line:ref.line,typeOnly:false,implementations:candidates.map(d=>d.file)})
    for(const candidate of candidates)if(model.files.get(candidate.file)?.role==='leaf')add('CPP_EXPORTED_LEAF_IMPLEMENTATION',candidate.file,candidate.line,'Function exposed in a public contract is implemented in an unlabeled leaf; use the Public owner role',{symbol:candidate.name,contract:contract.file})
    continue
   }
   const units=[...new Set(candidates.map(d=>d.unit))]
   if(units.length>1){
    // Platform implementations of one logical pair are ambiguous without a
    // compiler. Never select whichever happens to make the rule pass.
    add('CPP_AMBIGUOUS_SYMBOL',file.file,ref.line,'Project symbol has multiple possible source owners; binding is not proven',{symbol:ref.name,candidates:candidates.map(d=>({file:d.file,line:d.line}))});continue
   }
   const target=candidates[0]
   if(!knownUnits.has(target.unit)&&!declared.has(target.name))add('CPP_UNDECLARED_SOURCE_REFERENCE',file.file,ref.line,'Reference to a project implementation without its visible owning declaration/include',{symbol:ref.name,target:target.file})
   file.edges.push({kind:'symbol-reference',analysis:'conservative-lexical-symbol-index',specifier:ref.name,target:target.file,line:ref.line,typeOnly:false})
  }
 }
}
