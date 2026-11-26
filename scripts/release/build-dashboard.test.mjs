import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { movingBar, LogTail, renderDashboard, BuildDashboard } from "./build-dashboard.mjs";
import { runReleaseCommand, executeReleaseSteps } from "./build-installer.mjs";

const steps = [{ label: "Configure native VS2022 x64" }, { label: "Build native C++ Release" },
  { label: "Build Session Backend" }, { label: "Compile installer" }];

test("fixed rectangular gradient moves slowly in one direction without a percentage", () => {
  const frames = Array.from({ length: 61 }, (_, tick) => movingBar(32, tick));
  assert.ok(new Set(frames).size > 40);
  const colors = frame => [...frame.matchAll(/\x1b\[48;2;(\d+);(\d+);(\d+)m /g)]
    .map(match => match.slice(1).map(Number));
  for (const frame of frames) {
    assert.equal(stripVTControlCharacters(frame), " ".repeat(32));
    assert.equal(colors(frame).length, 32);
    assert.ok(frame.endsWith("\x1b[49m"));
  }
  assert.equal(frames[0], frames[60], "loop returns to the muted track");
  const peak = tick => {
    const palette = colors(frames[tick]);
    return palette.findIndex(rgb => rgb[1] === Math.max(...palette.map(color => color[1])));
  };
  assert.ok(peak(20) < peak(30) && peak(30) < peak(40));
  assert.ok(new Set(colors(frames[30]).map(rgb => rgb.join(","))).size > 8);
});

test("two panels show real step state and the raw log tail; small terminals remain usable", () => {
  const props = { columns: 120, rows: 22, version: "1.0.3", steps,
    states: ["done", "running", "waiting", "waiting"], active: 1, tick: 7,
    logs: ["cl.exe compiling source.cpp", "warning C4996", "error example"] };
  const lines = renderDashboard(props);
  assert.equal(lines.length, 21);
  assert.match(lines.join("\n"), /BUILD STEPS.*RAW LOG/);
  assert.match(lines.join("\n"), /✓ Bước 1: Configure native VS2022 x64/);
  assert.match(lines.join("\n"), /› Bước 2: Build native C\+\+ Release/);
  assert.match(lines.join("\n"), /cl\.exe compiling source\.cpp/);
  assert.equal(lines.filter(line => line.includes("\x1b[48;2;")).length, 1);
  assert.doesNotMatch(lines.join("\n"), /%/);
  assert.ok(lines.every(line => stripVTControlCharacters(line).length <= 119));
  const failed = renderDashboard({ ...props, states: ["done", "failed", "waiting", "waiting"] }).join("\n");
  assert.match(failed, /× Bước 2/);
  assert.doesNotMatch(failed, /\x1b\[48;2;/);
  assert.match(renderDashboard({ ...props, columns: 55, rows: 12 }).join("\n"), /Bước 2/);
});

test("animation redraws only its changing row, not the entire dashboard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-dashboard-gradient-"));
  const output = [];
  const stream = { isTTY: true, columns: 120, rows: 24, write: chunk => { output.push(String(chunk)); return true; } };
  const dashboard = new BuildDashboard({ version: "1.0.3", steps }, join(dir, "raw.log"),
    { stdout: stream, stderr: stream, interactive: true });
  try {
    dashboard.start(0, steps[0]);
    dashboard.tick = 20;
    dashboard.paint();
    output.length = 0;
    dashboard.tick = 21;
    dashboard.paint();
    const delta = output.join("");
    assert.doesNotMatch(delta, /\x1b\[2J|BUILD STEPS|RAW LOG/);
    assert.equal([...delta.matchAll(/\x1b\[\d+;1H/g)].length, 1);
    assert.match(delta, /\x1b\[48;2;/);
    output.length = 0;
    dashboard.paint();
    assert.equal(output.length, 0);
  } finally {
    dashboard.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("log display handles CR, split UTF-8, independent stdout/stderr and terminal escapes", () => {
  const tail = new LogTail(3);
  tail.append("stdout", Buffer.from("old\rnew\r\n"));
  const bytes = Buffer.from("đang build");
  tail.append("stdout", bytes.subarray(0, 1));
  tail.append("stderr", Buffer.from("\x1b[31mwarning\x1b[0m\n"));
  tail.append("stdout", bytes.subarray(1));
  assert.deepEqual(tail.snapshot(), ["new", "warning", "đang build"]);
  tail.append("stdout", Buffer.from("\nfinal\n"));
  assert.deepEqual(tail.snapshot(), ["warning", "đang build", "final"]);
});

test("real subprocess output streams into the panel and file; failures stop later steps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-dashboard-"));
  const logPath = join(dir, "raw.log");
  const output = [];
  const stream = { isTTY: true, columns: 120, rows: 24, write: chunk => { output.push(String(chunk)); return true; } };
  const plan = { root: dir, version: "1.0.3", steps: [
    { label: "Fixture success", executable: process.execPath,
      args: ["-e", "console.log('raw stdout'); console.error('raw stderr')"] },
    { label: "Fixture failure", executable: process.execPath,
      args: ["-e", "console.error('real exit failure'); process.exit(7)"] },
    { label: "Must not execute", executable: process.execPath, args: ["-e", "console.log('UNEXPECTED')"] },
  ] };
  const dashboard = new BuildDashboard(plan, logPath, { stdout: stream, stderr: stream, interactive: true });
  try {
    await assert.rejects(executeReleaseSteps(plan, process.env, runReleaseCommand, undefined, dashboard),
      /Release stopped at: Fixture failure/);
    assert.deepEqual(dashboard.states, ["done", "failed", "waiting"]);
    assert.match(dashboard.tail.snapshot().join("\n"), /raw stdout/);
    assert.match(dashboard.tail.snapshot().join("\n"), /raw stderr/);
  } finally {
    dashboard.close();
    try {
      const log = await readFile(logPath, "utf8");
      assert.match(log, /raw stdout/);
      assert.match(log, /raw stderr/);
      assert.match(log, /real exit failure/);
      assert.doesNotMatch(log, /UNEXPECTED/);
      assert.match(output.join(""), /\x1b\[\?25h\x1b\[\?1049l/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("redirected output has no dashboard escapes and keeps the raw stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-dashboard-plain-"));
  const output = [];
  const stream = { write: chunk => { output.push(String(chunk)); return true; } };
  const dashboard = new BuildDashboard({ version: "1.0.3", steps }, join(dir, "raw.log"),
    { stdout: stream, stderr: stream, interactive: false });
  try {
    dashboard.start(0, steps[0]);
    dashboard.write("stderr", Buffer.from("compiler error\n"));
    dashboard.finish(0, false);
  } finally {
    dashboard.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.match(output.join(""), /compiler error/);
  assert.doesNotMatch(output.join(""), /\x1b\[/);
});
