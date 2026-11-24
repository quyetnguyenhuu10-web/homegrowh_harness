import net from 'node:net';
import { once } from 'node:events';

// Diagnostic of source Fetch header handling. Not independent G5.
const cases=[
 ['image duplicate','Content-Type: image/png\r\nContent-Type: image/jpeg'],
 ['SSE duplicate','Content-Type: text/event-stream\r\nContent-Type: application/json'],
 ['SSE duplicate after params','Content-Type: text/event-stream; charset=utf-8\r\nContent-Type: application/json'],
 ['SQLite duplicate','Content-Type: application/vnd.sqlite3\r\nContent-Type: application/vnd.sqlite3'],
 ['Latin-1','Content-Type: text/event-stream; label=\xe9'],
 ['whitespace','Content-Type:   image/png \t'],
];
const server=net.createServer(s=>{s.once('data',()=>{const [name,h]=cases.shift();console.log(name);s.end(Buffer.from('HTTP/1.1 200 OK\r\n'+h+'\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}','latin1'))})});
server.listen(0,'127.0.0.1');await once(server,'listening');
try {
 for(let i=0;i<6;i++){
  const r=await fetch('http://127.0.0.1:'+server.address().port,{signal:AbortSignal.timeout(5000)});
  const v=r.headers.get('content-type');
  console.log(JSON.stringify(v),'sse',/^text\/event-stream(?:;|$)/i.test(v),'image',/^image\/(?:png|jpeg|gif|webp)$/.test(v),'sqlite',v==='application/vnd.sqlite3');
  await r.arrayBuffer();
 }
} finally {await new Promise(r=>server.close(r))}
