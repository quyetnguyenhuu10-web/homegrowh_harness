import {build} from 'esbuild';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..');
await mkdir(resolve(root,'dist'),{recursive:true});
await build({
  entryPoints:[resolve(root,'src/vendor_tabs.public.tsx')],
  outfile:resolve(root,'dist/vendor-tabs.js'),
  platform:'browser',format:'iife',bundle:true,target:'es2022',
  minify:true,logLevel:'warning',
  loader:{'.svg':'dataurl'},
});
console.log('Floating vendor pill island built');
