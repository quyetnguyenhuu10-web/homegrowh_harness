import { openSync, writeSync, closeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

// Child logs are untrusted terminal text. Keep their original bytes in the
// log file, but never allow a child escape sequence to move our UI cursor.
function clean(value) {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .replaceAll("\t", "    ");
}

function cellWidth(character) {
  const cp = character.codePointAt(0);
  if (/\p{Mark}/u.test(character) || cp === 0x200d || cp === 0xfe0f) return 0;
  return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || cp >= 0x20000) ? 2 : 1;
}

function clip(value, width) {
  let result = "", used = 0;
  for (const character of value) {
    const size = cellWidth(character);
    if (used + size > width) break;
    result += character; used += size;
  }
  return result + " ".repeat(Math.max(0, width - used));
}

function wrap(value, width) {
  const result = [];
  let line = "", used = 0;
  for (const character of value) {
    const size = cellWidth(character);
    if (used + size > width) { result.push(line); line = ""; used = 0; }
    line += character; used += size;
  }
  result.push(line);
  return result;
}

export function movingBar(width, tick) {
  // Mintdim's muted track and soft green accent, rendered as one fixed
  // rectangular surface. A broad, feathered highlight travels left to
  // right over 6 seconds; it fades outside the bar before looping.
  const base = [22, 32, 46], accent = [74, 222, 128];
  const radius = Math.max(2, width * 0.26);
  const phase = ((tick % 60) + 60) % 60 / 60;
  const center = -radius + phase * (width - 1 + 2 * radius);
  let bar = "";
  for (let index = 0; index < width; index++) {
    const distance = Math.min(1, Math.abs(index - center) / radius);
    const weight = (1 + Math.cos(Math.PI * distance)) / 2;
    const rgb = base.map((channel, i) => Math.round(channel + (accent[i] - channel) * weight));
    bar += "\x1b[48;2;" + rgb.join(";") + "m ";
  }
  return bar + "\x1b[49m";
}

/** Bounded display tail. Decoders preserve split UTF-8 characters; CR
 * overwrites an in-progress line, as it does in the real terminal. */
export class LogTail {
  constructor(limit = 500) {
    this.limit = limit;
    this.lines = [];
    this.sequence = 0;
    this.pending = Object.fromEntries(["stdout", "stderr"].map(source =>
      [source, { text: "", carriage: false, sequence: 0 }]));
    this.decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  }
  append(source, bytes) {
    this.consume(source, this.decoders[source].write(bytes));
  }
  consume(source, text) {
    const pending = this.pending[source];
    if (text) pending.sequence = ++this.sequence;
    for (const character of text) {
      if (character === "\n") {
        this.lines.push(clean(pending.text));
        if (this.lines.length > this.limit) this.lines.shift();
        pending.text = ""; pending.carriage = false;
      } else if (character === "\r") pending.carriage = true;
      else {
        if (pending.carriage) { pending.text = ""; pending.carriage = false; }
        pending.text += character;
        // A pathological child may write a giant line without a newline.
        if (pending.text.length > 32768) pending.text = pending.text.slice(-16384);
      }
    }
  }
  snapshot() {
    return [...this.lines, ...Object.values(this.pending).filter(value => value.text)
      .sort((a, b) => a.sequence - b.sequence).map(value => clean(value.text))];
  }
  finish() {
    for (const [source, decoder] of Object.entries(this.decoders)) this.consume(source, decoder.end());
  }
}

const stateMark = { waiting: "·", running: "›", done: "✓", failed: "×" };
const stateText = { waiting: "Chờ", running: "Đang chạy", done: "Hoàn tất", failed: "Thất bại" };

/** Pure frame renderer, independent of build process and terminal I/O. */
export function renderDashboard({ columns, rows, version, steps, states, active, tick, logs }) {
  const width = Math.max(20, columns - 1);
  const height = Math.max(5, rows - 1);
  const header = clip(" HOMEGROWH HARNESS  |  RELEASE " + version + "  |  VS2022 x64", width);
  const status = active >= 0 ? "Bước " + (active + 1) + ": " + stateText[states[active]] : "Sẵn sàng";
  if (width < 76 || height < 10) {
    const content = [header, clip(status + " · " + (steps[active]?.label ?? ""), width),
      states[active] === "running" ? "  " + movingBar(width - 4, tick) + "  " : clip("", width),
      ...logs.flatMap(line => wrap(line, width)).slice(-Math.max(1, height - 4)).map(line => clip(line, width))];
    return content.slice(0, height);
  }
  const left = Math.max(36, Math.min(56, Math.floor(width * 0.43)));
  const right = width - left - 3;
  const border = (a, b, c) => a + "─".repeat(left) + b + "─".repeat(right) + c;
  const pair = (a, b) => "│" + clip(a, left) + "│" + clip(b, right) + "│";
  // A gradient row already occupies exactly left cells. Do not pass ANSI
  // background sequences through the plain-text clipper.
  const barPair = (bar, b) => "│" + bar + "│" + clip(b, right) + "│";
  const bodyRows = height - 6;
  const items = steps.map((step, i) => {
    const label = " " + stateMark[states[i]] + " Bước " + (i + 1) + ": " + step.label;
    const labels = wrap(label, left - 4).map((line, n) => n ? "   " + line : line);
    return i === active && states[i] === "running"
      ? [...labels, { bar: "   " + movingBar(left - 6, tick) + "   " }] : labels;
  });
  const all = items.flat();
  const activeRow = items.slice(0, Math.max(0, active)).reduce((sum, item) => sum + item.length, 0);
  const start = Math.max(0, Math.min(all.length - bodyRows, activeRow - Math.floor(bodyRows / 2)));
  const visible = all.slice(start, start + bodyRows);
  const tail = logs.flatMap(line => wrap(line, right - 2)).slice(-bodyRows);
  return [header, border("┌", "┬", "┐"),
    pair(" BUILD STEPS", " RAW LOG"),
    border("├", "┼", "┤"),
    ...Array.from({ length: bodyRows }, (_, i) => {
      const log = tail[i] === undefined ? "" : " " + tail[i];
      return visible[i]?.bar ? barPair(visible[i].bar, log) : pair(visible[i] ?? "", log);
    }),
    border("└", "┴", "┘"), clip(" " + status + "  |  Ctrl+C: dừng build", width)];
}

/** The progress animation owns only presentation. No timer decides whether
 * a build step has finished: success/failure comes from the child's exit. */
export class BuildDashboard {
  constructor(plan, logPath, { stdout = process.stdout, stderr = process.stderr,
    interactive = Boolean(stdout.isTTY && process.env.TERM !== "dumb" && process.env.HH_RELEASE_PLAIN !== "1") } = {}) {
    this.plan = plan;
    this.stdout = stdout;
    this.stderr = stderr;
    this.interactive = interactive;
    this.states = plan.steps.map(() => "waiting");
    this.active = -1;
    this.tick = 0;
    this.tail = new LogTail();
    this.logPath = logPath;
    this.fd = openSync(logPath, "wx");
    this.closed = false;
    this.restore = () => {
      if (this.screen) {
        this.screen = false;
        this.stdout.write("\x1b[?25h\x1b[?1049l");
      }
    };
    if (interactive) {
      this.screen = true;
      stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
      process.once("exit", this.restore);
      this.timer = setInterval(() => { this.tick++; this.paint(); }, 100);
      this.paint();
    }
  }
  paint() {
    if (!this.interactive || this.closed) return;
    const lines = renderDashboard({ columns: this.stdout.columns || 100, rows: this.stdout.rows || 30,
      version: this.plan.version, steps: this.plan.steps, states: this.states, active: this.active,
      tick: this.tick, logs: this.tail.snapshot() });
    // Keep all unchanged rows untouched. Previously clearing the whole
    // viewport on every animation tick caused the panels to flicker.
    const size = (this.stdout.columns || 100) + "x" + (this.stdout.rows || 30);
    let update = "";
    if (this.lastSize !== size) {
      update = "\x1b[2J";
      this.previousLines = [];
      this.lastSize = size;
    }
    for (let i = 0; i < Math.max(lines.length, this.previousLines.length); i++) {
      const line = lines[i] ?? "";
      if (line === this.previousLines[i]) continue;
      update += "\x1b[" + (i + 1) + ";1H\x1b[2K" + line;
    }
    this.previousLines = lines;
    if (update) this.stdout.write(update);
  }
  write(source, bytes) {
    if (this.closed) return;
    writeSync(this.fd, bytes);
    if (this.interactive) this.tail.append(source, bytes);
    else (source === "stderr" ? this.stderr : this.stdout).write(bytes);
  }
  start(index, step) {
    this.active = index; this.states[index] = "running"; this.tick = 0;
    const text = "\n[Release " + (index + 1) + "/" + this.plan.steps.length + "] " + step.label + "\n";
    // Step delimiters are written to the saved log; the right pane is child output only.
    writeSync(this.fd, text);
    if (!this.interactive) this.stdout.write(text);
    this.paint();
  }
  finish(index, ok) {
    this.states[index] = ok ? "done" : "failed";
    writeSync(this.fd, "\n[" + (ok ? "PASS" : "FAIL") + "] " + this.plan.steps[index].label + "\n");
    this.paint();
  }
  close() {
    if (this.closed) return;
    this.tail.finish();
    this.paint();
    this.closed = true;
    clearInterval(this.timer);
    process.removeListener("exit", this.restore);
    this.restore();
    closeSync(this.fd);
    if (this.interactive) {
      for (const [i, step] of this.plan.steps.entries())
        this.stdout.write(stateMark[this.states[i]] + " Bước " + (i + 1) + ": " + step.label + " — " + stateText[this.states[i]] + "\n");
    }
    this.stdout.write("Raw log: " + this.logPath + "\n");
  }
}
