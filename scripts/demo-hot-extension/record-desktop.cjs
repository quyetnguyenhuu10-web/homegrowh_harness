#!/usr/bin/env node
"use strict";

// Records the real Electron renderer over its Chrome DevTools endpoint.
// Launch the production desktop separately with --remote-debugging-port=PORT.
// No renderer injection, replacement HTML, or changes to the running app.
const { spawn, spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const { performance } = require("node:perf_hooks");

const sleep = ms => new Promise(done => setTimeout(done, ms));
const defaultOutput = resolve(__dirname, "out", "production-desktop.mp4");
const portableFfmpeg = resolve(__dirname,
  "node_modules", "@ffmpeg-installer", "win32-x64", "ffmpeg.exe");
const help = [
  "Capture the ACTUAL running Homegrowh Harness Electron renderer to MP4.",
  "",
  "Usage:",
  "  node scripts/demo-hot-extension/record-desktop.cjs --cdp-port=9222 [options]",
  "",
  "Required: --cdp-port=PORT             Electron --remote-debugging-port",
  "Options:  --out=FILE                  MP4 output (default: " + defaultOutput + ")",
  "          --seconds=NUMBER            Max capture duration (default: 45)",
  "          --fps=NUMBER                Video FPS 1..30 (default: 15)",
  "          --width=NUMBER              Output width, even (default: 1280)",
  "          --height=NUMBER             Output height, even (default: 800)",
  "          --ffmpeg=PATH               ffmpeg executable (or FFMPEG_PATH env)",
  "          --stop-file=PATH            Stop cleanly when this file appears",
  "          --ready-file=PATH           Write JSON marker when recording starts",
  "          --url-contains=STRING       Target page URL selector (default: /index.html)",
  "          --connect-timeout=SECONDS   Wait for renderer (default: 35)",
  "          --overwrite                Explicitly replace an existing output",
  "          --help                     Show this help",
  "",
  "Output events: RECORDER_READY and RECORDER_DONE JSON on stdout.",
  "Requires Node 22+ and ffmpeg with libx264. Does not launch or stop Electron.",
  "Portable encoder setup (Windows):",
  "  npm install --no-save --no-package-lock --ignore-scripts --prefix " +
    "scripts/demo-hot-extension @ffmpeg-installer/win32-x64",
].join("\n");

function parseArgs(argv) {
  const options = {
    out: defaultOutput, seconds: 45, fps: 15, width: 1280, height: 800,
    ffmpeg: process.env.FFMPEG_PATH ||
      (existsSync(portableFfmpeg) ? portableFfmpeg : "ffmpeg"),
    urlContains: "/index.html", connectTimeout: 35, overwrite: false,
  };
  const mapping = new Map([
    ["--cdp-port", "cdpPort"], ["--out", "out"], ["--seconds", "seconds"],
    ["--fps", "fps"], ["--width", "width"], ["--height", "height"],
    ["--ffmpeg", "ffmpeg"], ["--stop-file", "stopFile"],
    ["--ready-file", "readyFile"], ["--url-contains", "urlContains"],
    ["--connect-timeout", "connectTimeout"],
  ]);
  for (let index = 0; index < argv.length; index++) {
    const input = argv[index];
    if (input === "--help" || input === "-h") return { help: true };
    if (input === "--overwrite") { options.overwrite = true; continue; }
    const separator = input.indexOf("=");
    const name = separator < 0 ? input : input.slice(0, separator);
    const key = mapping.get(name);
    if (!key) throw Error("Unknown recorder argument: " + input);
    const value = separator >= 0 ? input.slice(separator + 1) : argv[++index];
    if (!value || value.startsWith("--")) throw Error(name + " needs a value");
    options[key] = value;
  }
  for (const [key, min, max, integral] of [
    ["cdpPort", 1, 65535, true], ["seconds", 0.1, 3600, false],
    ["fps", 1, 30, true], ["width", 320, 3840, true],
    ["height", 240, 2160, true], ["connectTimeout", 1, 180, false],
  ]) {
    const value = Number(options[key]);
    if (!Number.isFinite(value) || value < min || value > max ||
      (integral && !Number.isInteger(value)))
      throw Error("Invalid --" + key + ": expected " + min + ".." + max);
    options[key] = value;
  }
  if (!Number.isInteger(options.width / 2) || !Number.isInteger(options.height / 2))
    throw Error("Output width and height must be even for H.264");
  for (const key of ["out", "stopFile", "readyFile"]) {
    if (options[key]) options[key] = resolve(options[key]);
  }
  if (options.stopFile && existsSync(options.stopFile))
    throw Error("Stale --stop-file exists: " + options.stopFile + ". Remove it first.");
  if (options.readyFile && existsSync(options.readyFile))
    throw Error("Stale --ready-file exists: " + options.readyFile + ". Remove it first.");
  if (!options.overwrite && existsSync(options.out))
    throw Error("Output already exists (use --overwrite): " + options.out);
  if (typeof WebSocket !== "function" || typeof fetch !== "function")
    throw Error("Node 22+ with built-in fetch and WebSocket is required");
  return options;
}

function verifyFfmpeg(executable) {
  const check = spawnSync(executable, ["-hide_banner", "-version"], {
    encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  if (check.error || check.status !== 0)
    throw Error("ffmpeg unavailable at " + executable + ": " +
      (check.error?.message || check.stderr?.slice(0, 500) || check.status) +
      ". Install ffmpeg or pass --ffmpeg=PATH.");
}

async function findRenderer(port, urlContains, timeoutMs) {
  const endpoint = "http://127.0.0.1:" + port + "/json/list";
  const deadline = performance.now() + timeoutMs;
  let reason = "CDP endpoint has not returned a page";
  while (performance.now() < deadline) {
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(1600) });
      if (!response.ok) throw Error("HTTP " + response.status);
      const pages = await response.json();
      if (!Array.isArray(pages)) throw Error("Unexpected /json/list response");
      const target = pages.find(page =>
        page.type === "page" && page.url?.includes(urlContains) &&
        page.webSocketDebuggerUrl);
      if (target) return target;
      reason = "No page URL containing " + JSON.stringify(urlContains) +
        "; observed: " + pages.map(page => page.url).join(", ").slice(0, 600);
    } catch (error) {
      reason = String(error?.message || error);
    }
    await sleep(180);
  }
  throw Error("Electron renderer discovery timed out at " + endpoint + ": " + reason);
}

async function connect(url, onScreencastFrame) {
  const socket = new WebSocket(url);
  await new Promise((done, fail) => {
    const timeout = setTimeout(() => fail(Error("CDP WebSocket connect timed out")), 10000);
    socket.addEventListener("open", () => { clearTimeout(timeout); done(); }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      fail(Error("Cannot connect to renderer DevTools WebSocket"));
    }, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  let closedError = null;
  function sendRaw(method, params) {
    const id = ++nextId;
    socket.send(JSON.stringify({ id, method, params }));
    return id;
  }
  const client = {
    get closedError() { return closedError; },
    async send(method, params = {}, timeoutMs = 10000) {
      if (socket.readyState !== WebSocket.OPEN)
        throw closedError || Error("CDP connection closed");
      const id = ++nextId;
      return await new Promise((done, fail) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          fail(Error("CDP command timed out: " + method));
        }, timeoutMs);
        pending.set(id, {
          done: value => { clearTimeout(timeout); done(value); },
          fail: error => { clearTimeout(timeout); fail(error); },
        });
        try { socket.send(JSON.stringify({ id, method, params })); }
        catch (error) { pending.delete(id); clearTimeout(timeout); fail(error); }
      });
    },
    close() { if (socket.readyState === WebSocket.OPEN) socket.close(); },
  };
  socket.addEventListener("message", event => {
    let message;
    try { message = JSON.parse(String(event.data)); }
    catch { return; }
    if (typeof message.id === "number") {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.fail(Error(JSON.stringify(message.error)));
      else waiting.done(message.result);
      return;
    }
    if (message.method !== "Page.screencastFrame") return;
    try {
      onScreencastFrame(message.params);
      // Acknowledge immediately or Chrome throttles/stalls screencast frames.
      if (socket.readyState === WebSocket.OPEN)
        sendRaw("Page.screencastFrameAck", { sessionId: message.params.sessionId });
    } catch (error) {
      closedError = error;
    }
  });
  function onClose(error) {
    closedError ||= error;
    for (const request of pending.values()) request.fail(closedError);
    pending.clear();
  }
  socket.addEventListener("close", () => onClose(Error("Electron renderer/CDP disconnected")));
  socket.addEventListener("error", () => onClose(Error("Electron renderer CDP socket error")));
  return client;
}

function startEncoder(options, temporaryOutput) {
  // Padding preserves the whole application window, including its composer.
  const scale = "scale=" + options.width + ":" + options.height +
    ":force_original_aspect_ratio=decrease";
  const pad = "pad=" + options.width + ":" + options.height + ":(ow-iw)/2:(oh-ih)/2";
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "image2pipe", "-framerate", String(options.fps),
    "-c:v", "mjpeg", "-i", "pipe:0",
    "-vf", scale + "," + pad + ",setsar=1",
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-n", temporaryOutput,
  ];
  const ffmpeg = spawn(options.ffmpeg, args, {
    stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
  });
  let stderr = "";
  ffmpeg.stderr.on("data", chunk => {
    stderr = (stderr + String(chunk)).slice(-10000);
  });
  const exited = new Promise((done, fail) => {
    ffmpeg.once("error", fail);
    ffmpeg.once("close", (code, signal) => done({ code, signal }));
  });
  // Do not let an early ffmpeg failure cause an unhandled pipe error.
  ffmpeg.stdin.on("error", () => {});
  return { ffmpeg, exited, get stderr() { return stderr; } };
}

function writeFrame(stream, frame) {
  return new Promise((done, fail) => {
    if (stream.destroyed || stream.writableEnded)
      return fail(Error("FFmpeg input closed unexpectedly"));
    const onError = error => { cleanup(); fail(error); };
    const onDrain = () => { cleanup(); done(); };
    const timeout = setTimeout(() => {
      cleanup();
      fail(Error("FFmpeg stdin backpressure exceeded 12 seconds"));
    }, 12000);
    function cleanup() {
      clearTimeout(timeout);
      stream.off("error", onError);
      stream.off("drain", onDrain);
    }
    stream.once("error", onError);
    if (stream.write(frame)) { cleanup(); done(); }
    else stream.once("drain", onDrain);
  });
}

async function closeEncoder(encoder) {
  encoder.ffmpeg.stdin.end();
  let timeout;
  let result;
  try {
    result = await Promise.race([
      encoder.exited,
      new Promise((_, fail) => {
        timeout = setTimeout(() => {
          encoder.ffmpeg.kill();
          fail(Error("FFmpeg did not finish within 20 seconds"));
        }, 20000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  if (result.code !== 0)
    throw Error("FFmpeg failed (" + result.code + ", " + result.signal +
      "): " + encoder.stderr);
}

async function record(options) {
  verifyFfmpeg(options.ffmpeg);
  const page = await findRenderer(options.cdpPort, options.urlContains,
    options.connectTimeout * 1000);
  let newestFrame = null;
  let updates = 0;
  const client = await connect(page.webSocketDebuggerUrl, params => {
    const frame = Buffer.from(params.data, "base64");
    if (frame.length < 4 || frame[0] !== 0xff || frame[1] !== 0xd8)
      throw Error("Renderer returned a non-JPEG screen frame");
    newestFrame = frame;
    updates++;
  });
  const temporaryOutput = options.out + ".recording-" + process.pid + ".mp4";
  let encoder;
  let completed = false;
  let frames = 0;
  let stoppedBy = "duration";
  let signalStop = null;
  const onInterrupt = () => { signalStop = "SIGINT"; };
  const onTerminate = () => { signalStop = "SIGTERM"; };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    await client.send("Page.enable");
    await client.send("Page.startScreencast", {
      format: "jpeg", quality: 83,
      maxWidth: options.width, maxHeight: options.height,
      everyNthFrame: 1,
    });
    const firstFrameDeadline = performance.now() + 12000;
    while (performance.now() < firstFrameDeadline) {
      if (newestFrame) break;
      if (client.closedError) throw client.closedError;
      if (signalStop) throw Error("Recording interrupted before first frame");
      await sleep(35);
    }
    if (!newestFrame)
      throw Error("No screencast frame within 12 seconds. Ensure the Electron window is visible.");
    if (existsSync(temporaryOutput))
      throw Error("Temporary capture path already exists: " + temporaryOutput);
    mkdirSync(dirname(options.out), { recursive: true });
    if (options.readyFile) mkdirSync(dirname(options.readyFile), { recursive: true });
    encoder = startEncoder(options, temporaryOutput);
    const started = performance.now();
    const ready = {
      pid: process.pid, out: options.out, cdpPort: options.cdpPort,
      target: page.url, fps: options.fps, width: options.width, height: options.height,
    };
    if (options.readyFile)
      writeFileSync(options.readyFile, JSON.stringify(ready) + "\n", { flag: "wx" });
    process.stdout.write("RECORDER_READY " + JSON.stringify(ready) + "\n");
    while (true) {
      if (signalStop) { stoppedBy = signalStop; break; }
      if (options.stopFile && existsSync(options.stopFile)) {
        stoppedBy = "stop-file";
        break;
      }
      if (client.closedError) throw client.closedError;
      const due = started + frames * 1000 / options.fps;
      if (due >= started + options.seconds * 1000) break;
      const delay = due - performance.now();
      if (delay > 0) await sleep(Math.min(delay, 100));
      else {
        await writeFrame(encoder.ffmpeg.stdin, newestFrame);
        frames++;
      }
    }
    await closeEncoder(encoder);
    encoder = null;
    if (!existsSync(temporaryOutput))
      throw Error("FFmpeg finished without producing an MP4");
    if (existsSync(options.out)) {
      if (!options.overwrite) throw Error("Output appeared during capture: " + options.out);
      rmSync(options.out);
    }
    renameSync(temporaryOutput, options.out);
    completed = true;
    process.stdout.write("RECORDER_DONE " + JSON.stringify({
      out: options.out, frames, fps: options.fps,
      durationSeconds: Number((frames / options.fps).toFixed(2)),
      screencastUpdates: updates, stoppedBy,
    }) + "\n");
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    try { await client.send("Page.stopScreencast", {}, 1500); } catch {}
    client.close();
    if (encoder) {
      encoder.ffmpeg.stdin.destroy();
      encoder.ffmpeg.kill();
      await encoder.exited.catch(() => {});
    }
    if (!completed) rmSync(temporaryOutput, { force: true });
  }
}

(async () => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(help + "\n"); return; }
  await record(options);
})().catch(error => {
  process.stderr.write("RECORDER_ERROR " + (error?.stack || String(error)) + "\n");
  process.exitCode = 1;
});
