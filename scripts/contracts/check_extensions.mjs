// Endpoint declarations are owned by each standalone application. Reject
// the retired executable plugin loader and cross-owner dependency declarations.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

export function checkExtensions(root = fileURLToPath(new URL("../..", import.meta.url))) {
  const violations = [];
  const reject = (file, code) => {
    if (fs.existsSync(path.join(root, file))) violations.push({code, file});
  };
  reject("package/plugin", "LEGACY_FRAMEWORK");
  reject("configs/extension.toml", "LEGACY_EXTENSION_MANIFEST");
  const directory = path.join(root, "plugins");
  if (fs.existsSync(directory)) for (const app of fs.readdirSync(directory, {withFileTypes:true})) {
    if (!app.isDirectory()) continue;
    reject(`plugins/${app.name}/plugin.json`, "LEGACY_EXTENSION_MANIFEST");
    const file=`plugins/${app.name}/extension.toml`;
    const present=fs.existsSync(path.join(root,file));
    if (!present) {
      if(fs.existsSync(path.join(directory,app.name,"direct-entry.mjs"))) violations.push({code:"MISSING_ENDPOINT_DECLARATION",file});
      continue;
    }
    const validPath=s=>typeof s==="string"&&s.length<=256&&/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(s)&&!s.split("/").some(x=>x==="."||x==="..");
    try {
      const v=parse(fs.readFileSync(path.join(root,file),"utf8"));
      const e=v.endpoints, ops=v.operations??{};
      const allowed=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
      const id=app.name==="codex_gateway"?"codex-gateway":app.name;
      if(!allowed(v,["id","entry","endpoints","operations"])||v.id!==id||v.entry!=="direct-entry.mjs"||
        !allowed(e,["info","open","close"])||![e.info,e.open,e.close].every(validPath)||new Set(Object.values(e)).size!==3||
        !allowed(ops,Object.keys(ops))||!Object.entries(ops).every(([name,op])=>/^[a-zA-Z0-9_-]{1,80}$/.test(name)&&!["info","open","close"].includes(name)&&
          allowed(op,["method","path"])&&["GET","POST"].includes(op.method)&&validPath(op.path)&&!Object.values(e).includes(op.path)))
        violations.push({code:"INVALID_ENDPOINT_DECLARATION",file});
    } catch { violations.push({code:"INVALID_ENDPOINT_DECLARATION",file}); }
  }
  return {violations};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {violations} = checkExtensions();
  for (const v of violations) console.error(`${v.code}: ${v.file}`);
  console.log(`Standalone extension contracts: ${violations.length} violations`);
  process.exitCode = violations.length ? 1 : 0;
}
