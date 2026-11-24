import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { once } from 'node:events';
const bytes=gzipSync(Buffer.from('{"value":{"ok":true},"error":null}'));
const truncated=bytes.subarray(0,bytes.length-4);
writeFileSync('tests/truncated-gzip.bin',truncated);
const server=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json','Content-Encoding':'gzip','Content-Length':truncated.length,'Connection':'close'});res.end(truncated)});
server.listen(0,'127.0.0.1');await once(server,'listening');
try { const response=await fetch('http://127.0.0.1:'+server.address().port,{signal:AbortSignal.timeout(10000)}); console.log('NODE_FETCH', JSON.stringify(await response.json())); }
finally { await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve())); }
