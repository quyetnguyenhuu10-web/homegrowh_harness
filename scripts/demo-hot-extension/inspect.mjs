// Diagnostic read-only CDP inspector for an already-running demo window.
const port = process.argv[2];
const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
const page = pages.find(item => item.type === "page" && item.url.includes("/index.html"));
if (!page) throw Error("No production Electron page");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(done => socket.onopen = done);
socket.onmessage = event => {
  const reply = JSON.parse(event.data);
  if (reply.id === 1) {
    console.log(JSON.stringify(reply.result?.result?.value, null, 2));
    socket.close();
  }
};
socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
  params: { expression: "JSON.stringify({ text: document.querySelector('.hh-chat-container')?.innerText?.slice(-6000), panel: document.querySelector('#hh-host-panel')?.innerText?.slice(0,1500), installed: !!document.querySelector('[data-extension-id=agent-demo-spark]'), status: document.documentElement.dataset.desktopReady })",
    awaitPromise: true, returnByValue: true } }));
