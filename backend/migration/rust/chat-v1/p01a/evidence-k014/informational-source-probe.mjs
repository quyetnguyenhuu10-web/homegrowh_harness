import net from 'node:net'
import {once} from 'node:events'
const body='{"value":true,"error":null}'
for (const statuses of [[100],[101],[102],[103],[104],[199],[100,103],[103,100],[100,100]]) {
  const server=net.createServer(socket => {
    socket.once('data',()=>socket.end(statuses.map(status=>`HTTP/1.1 ${status} Interim\r\n\r\n`).join('')+`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  let outcome
  try { const response=await fetch(`http://127.0.0.1:${server.address().port}/`); outcome={ok:true,status:response.status,value:await response.json()} }
  catch(error){outcome={ok:false,name:error.name,message:error.message,cause:error.cause?.code,causeMessage:error.cause?.message}}
  console.log(JSON.stringify({statuses,...outcome}))
  await new Promise(resolve=>server.close(resolve))
}
