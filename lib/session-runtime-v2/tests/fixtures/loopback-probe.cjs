// Minimal regression probe for a sandboxed Node.js process using local TCP.
const { createServer } = require("node:http");
const server = createServer((_request, response) => response.end("LOOPBACK_OK"));
server.on("error", error => {
  console.error("LOOPBACK_LISTEN_FAILED", error.code, error.message);
  process.exitCode = 1;
});
server.listen(0, "127.0.0.1", async () => {
  try {
    const target = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(target, { signal: AbortSignal.timeout(3000) });
    const text = await response.text();
    if (text !== "LOOPBACK_OK") throw Error(`Unexpected response ${text}`);
    console.log("LOOPBACK_FETCH_OK", response.status);
  } catch (error) {
    console.error("LOOPBACK_FETCH_FAILED", error.cause?.code ?? error.code ?? error.name,
      error.cause?.message ?? error.message);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
