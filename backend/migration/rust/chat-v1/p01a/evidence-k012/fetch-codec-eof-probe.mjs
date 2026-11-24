// Source Node Fetch codec behavior, K012 implementer diagnostic.
// All inputs are complete HTTP entities; only encoded representation is cut.
import { once } from 'node:events';
import http from 'node:http';
import assert from 'node:assert/strict';

const fixtures = [
  ['gzip', '1f8b080000000000000acb48cdc9c95728cf2fca49010085114a0d0b000000', 11],
  ['deflate-zlib', '789ccb48cdc9c95728cf2fca4901001a0b045d', 3],
  ['deflate-raw', 'cb48cdc9c95728cf2fca490100', 1],
  ['br', '0b058068656c6c6f20776f726c6403', 3],
];
const cases = fixtures.flatMap(([name, hex, offset]) => {
  const full = Buffer.from(hex, 'hex');
  return Array.from({length:full.length+1}, (_, cut) => ({
    name, encoding:name.startsWith('deflate')?'deflate':name,
    body:full.subarray(0,cut), cut,
    expected:Buffer.from('hello world').subarray(0, Math.min(11,Math.max(0,cut-offset))),
  }));
});
let observed=0;
const server=http.createServer((req,res)=>{
  const c=cases[Number(req.url.slice(1))];
  assert.ok(c);
  res.writeHead(200,{'Content-Encoding':c.encoding,'Content-Type':'image/png','Content-Length':c.body.length,'Connection':'close'});
  res.end(c.body);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  for(let i=0;i<cases.length;i++){
    const c=cases[i];
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/'+i,{signal:AbortSignal.timeout(10000)});
    const data=Buffer.from(await r.arrayBuffer());
    assert.deepEqual(data,c.expected,`${c.name} cut ${c.cut}`);
    console.log(JSON.stringify({coding:c.name,cut:c.cut,output:data.toString('hex')}));
    observed++;
  }
  console.log(JSON.stringify({node:process.version,observed,passed:observed}));
} finally {
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
}
