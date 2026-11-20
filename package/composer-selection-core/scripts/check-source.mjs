import {readdirSync,readFileSync,existsSync} from 'node:fs'
import {resolve,relative,isAbsolute,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../src',import.meta.url))
function dependency(file,spec){
 if(!spec.startsWith('./'))throw Error('SDK must not import application/framework/another package: '+file+' -> '+spec)
 const target=resolve(dirname(file),spec),rel=relative(root,target)
 if(rel==='..'||rel.startsWith('../')||rel.startsWith('..\\')||isAbsolute(rel))throw Error('SDK source escape: '+spec)
 if(!existsSync(target.replace(/\.js$/,'.ts')))throw Error('Missing SDK-owned module: '+spec)
}
function scan(dir){for(const entry of readdirSync(dir,{withFileTypes:true})){
 const file=resolve(dir,entry.name);if(entry.isDirectory()){scan(file);continue}
 if(!entry.name.endsWith('.ts'))throw Error('TypeScript source only: '+file)
 const text=readFileSync(file,'utf8')
 if(/\b(?:import|require)\s*\((?!\s*["'])/.test(text))throw Error('Non-literal dynamic dependency: '+file)
 for(const match of text.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g))dependency(file,match[1])
}}
scan(root)
console.log('Composer Selection Core: closed TypeScript source, no application/framework/package dependencies')
