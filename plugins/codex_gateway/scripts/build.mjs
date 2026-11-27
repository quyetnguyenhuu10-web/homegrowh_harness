// Node-only TypeScript-to-JavaScript build; no Bun runtime or bundler.
import { stripTypeScriptTypes, createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname, extname } from "node:path";
import { spawnSync } from "node:child_process";
const root=resolve(import.meta.dirname,".."),dist=resolve(root,"dist");
const astryxRoot=resolve(root,"../../package/vendor-tab-ui");
const resolvePackage=createRequire(import.meta.url);
const task=spawnSync(process.execPath,["scripts/build-backend.mjs"],{cwd:root,stdio:"inherit",windowsHide:true});
if(task.error)throw task.error;
if(task.status!==0)process.exit(task.status??1);
const astryx=spawnSync(process.execPath,["scripts/build.mjs"],{cwd:astryxRoot,stdio:"inherit",windowsHide:true});
if(astryx.error)throw astryx.error;
if(astryx.status!==0)process.exit(astryx.status??1);
await mkdir(dist,{recursive:true});
const ids=new Map(),modules=[];
async function collect(file){
 file=resolve(file);if(ids.has(file))return ids.get(file);
 const id=modules.length;ids.set(file,id);modules.push(null);
 const raw=await readFile(file,"utf8");
 if(extname(file)===".json"){modules[id]=`function(module){module.exports=${JSON.stringify(JSON.parse(raw))}}`;return id}
 const imports=[];
 let js=stripTypeScriptTypes(raw,{mode:"transform",sourceUrl:file});
 js=js.replace(/^import\s+(\{[^}]+\}|\w+)\s+from\s+["']([^"']+)["'];?\s*$/gm,(_,binding,spec)=>{
  const index=imports.push({binding,spec})-1;return `const __dep_${index}=__load(__DEP_${index}__);\n`+
    (binding.startsWith("{")?`const ${binding}=__dep_${index};`:`const ${binding}=__dep_${index}.default??__dep_${index};`);
 });
 js=js.replace(/^import\s*["']([^"']+)["'];?\s*$/gm,(_,spec)=>{const index=imports.push({binding:null,spec})-1;return `__load(__DEP_${index}__);`});
 // An authored Public adapter may re-export a named symbol from its single
 // implementation. Resolve it in the same module graph rather than asking the
 // browser to load a separate CommonJS/ESM module at runtime.
 js=js.replace(/^export\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?\s*$/gm,(_,names,spec)=>{
  const index=imports.push({binding:null,spec})-1;
  const bindings=names.split(",").map(item=>item.trim()).filter(Boolean);
  if(!bindings.length||bindings.some(item=>!/^\w+(?:\s+as\s+\w+)?$/.test(item)))
   throw Error("Unsupported named Public re-export in "+file);
  return `const __reexport_${index}=__load(__DEP_${index}__);\n`
    +bindings.map(item=>{
      const [name,alias]=item.split(/\s+as\s+/);
      return `module.exports.${alias??name}=__reexport_${index}.${name};`;
    }).join("\n");
 });
 const exports=[];
 js=js.replace(/^export\s+(async\s+)?function\s+(\w+)/gm,(_,asyncName,name)=>{exports.push(name);return `${asyncName||""}function ${name}`});
 js=js.replace(/^export\s+(const|let|class)\s+(\w+)/gm,(_,kind,name)=>{exports.push(name);return `${kind} ${name}`});
 js=js.replace(/^export\s*\{\s*\}\s*;?/gm,"");
 if(/^export\s/m.test(js))throw Error("Unsupported browser export in "+file);
 for(let i=0;i<imports.length;i++){
  const spec=imports[i].spec;
  // Resolve only the published, browser-safe Public APIs through the real
  // package exports; no private source alias or runtime module loader.
  if(!spec.startsWith(".")&&spec!=="@hh/vendor-tab-ui/canvas"&&spec!=="@hh/desktop-protocol/vendor-title"
    &&spec!=="@hh/desktop-protocol/plugin-language"
    &&spec!=="@hh/error-contract")
    throw Error("Non-local browser dependency: "+spec);
  const path=spec.startsWith(".")?resolve(dirname(file),spec):spec==="@hh/vendor-tab-ui/canvas"
    ?resolve(astryxRoot,"src/conversation_canvas.public.ts"):resolvePackage.resolve(spec);
  // The browser graph is authored in TypeScript. A previously generated .mjs
  // must never shadow a newer .mts, even when both paths exist on disk.
  const candidates=[path.replace(/\.mjs$/,".mts"),path.replace(/\.js$/,".ts"),
    path+".ts",path+".json",path];
  let found;
  for(const candidate of candidates){try{await readFile(candidate);found=candidate;break}catch(e){if(e.code!=="ENOENT")throw e}}
  if(!found)throw Error("Missing browser import "+spec+" from "+file);
  js=js.replaceAll(`__DEP_${i}__`,String(await collect(found)));
 }
 js+= "\n"+exports.map(name=>`module.exports.${name}=${name};`).join("\n");
 modules[id]=`function(module,exports,__load){\n${js}\n}`;
 return id;
}
const entry=await collect(resolve(root,"src/ui/embedded.public.ts"));
const bundle=`(()=>{"use strict";const __modules=[${modules.join(",\n")}],__cache={};function __load(id){if(__cache[id])return __cache[id].exports;const module={exports:{}};__cache[id]=module;__modules[id](module,module.exports,__load);return module.exports}__load(${entry})})();\n`;
// Astryx's actual React TabList lives only in the vendor panel, not in Host
// tab chrome. The vendor's existing DOM bundle keeps its own lifecycle.
const astryxJS=await readFile(resolve(astryxRoot,"dist/vendor-tabs.js"),"utf8");
const astryxCSS=await readFile(resolve(astryxRoot,"dist/vendor-tabs.css"),"utf8");
await writeFile(resolve(dist,"embedded.js"),astryxJS+"\n"+bundle);
await writeFile(resolve(dist,"panel.html"),await readFile(resolve(root,"src/ui/panel.html")));
await writeFile(resolve(dist,"embedded.css"),await readFile(resolve(root,"src/ui/embedded.css"),"utf8")+"\n"+await readFile(resolve(root,"src/presentation/error_banner/styles.css"),"utf8")+"\n"+astryxCSS);
console.log("Codex Gateway Node build complete:",dist);

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
