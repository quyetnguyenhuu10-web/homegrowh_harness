import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"

test("all six user icons keep byte-for-byte original uploaded SVG artwork", () => {
  const expected = {
    "alarm.svg": "df3baf906c182ced1ab229bab7bcb77bbd4c6934ca58c0a08af19ef2a7392037",
    "copy.svg": "65e390d07150f23eff9563496c56b5f7e604d77675e4fb8c6e066702f554b1d6",
    "like-filled.svg": "54880663232914d1cba13296b22f985018054c7c0c6d5fd83da7c389b0e7572c",
    "like-outline.svg": "2db9e963824522cdb21f353b9287d87bb50ec06c39b5651fe25038965056f3bd",
    "dislike-filled.svg": "bb11e7de5ffd87a0fe26b8af1832897c98373571f5ee0cb3bb39598384e917ef",
    "dislike-outline.svg": "fb931fbc53d2996cfe8abeb46df8e19cc77e9434f5d207d6f6eca7d8caaa3633",
  }
  for (const [name, hash] of Object.entries(expected)) {
    const original = readFileSync(new URL(`../src/presentation/chat_container/session_icons/${name}`, import.meta.url))
    assert.equal(createHash("sha256").update(original).digest("hex"), hash, name)
  }
})

test("production icons inline the exact SVG bytes, never broken relative asset paths", () => {
  const component = readFileSync(new URL("../src/presentation/chat_container/work_duration.tsx",
    import.meta.url), "utf8")
  const icons = {
    alarmIcon: "alarm.svg",
    copyIcon: "copy.svg",
    likeFilledIcon: "like-filled.svg",
    likeOutlineIcon: "like-outline.svg",
    dislikeFilledIcon: "dislike-filled.svg",
    dislikeOutlineIcon: "dislike-outline.svg",
  }
  for (const [variable, name] of Object.entries(icons)) {
    const encoded = component.match(new RegExp(`const ${variable} = "data:image/svg\\+xml;base64,([^"]+)"`))?.[1]
    assert.ok(encoded, `Missing bundled SVG source: ${name}`)
    const embedded = Buffer.from(encoded, "base64")
    const original = readFileSync(new URL(`../src/presentation/chat_container/session_icons/${name}`,
      import.meta.url))
    assert.ok(embedded.equals(original), `Bundled SVG differs from uploaded ${name}`)
  }
  assert.doesNotMatch(component, /from "\.\/session_icons\/[^"]+\.svg"/)
})

test("Copy, Like and Dislike use the exact uploaded twelve-dot animation while pending", () => {
  const svg = readFileSync(new URL("../src/presentation/chat_container/session_icons/12DotsScaleRotate.svg",
    import.meta.url))
  assert.equal(createHash("sha256").update(svg).digest("hex"),
    "724499e154dc65d066b065821aa2cd0cba6f613526709e8102f6dab335e59812")
  const component = readFileSync(new URL("../src/presentation/chat_container/work_duration.tsx",
    import.meta.url), "utf8")
  const encoded = component.match(/const copyProgressIcon = "data:image\/svg\+xml;base64,([^"]+)"/)?.[1]
  assert.ok(encoded, "The original animation must be self-contained for WebContentsView")
  assert.ok(Buffer.from(encoded, "base64").equals(svg))
  assert.match(component, /copyingActive \? copyProgressIcon : copyIcon/)
  assert.match(component, /ratingPending === "like" \? copyProgressIcon/)
  assert.match(component, /ratingPending === "dislike" \? copyProgressIcon/)
  assert.doesNotMatch(component, /chat-work-duration__line/)
})

test("finalized clock is tinted gray instead of black without changing the running animation", () => {
  const css = readFileSync(new URL("../src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  const rule = css.match(/\.chat-work-duration\[data-duration-mode="finalized"\] \.chat-work-duration__icon\s*\{([^}]+)\}/)?.[1]
  assert.ok(rule, "Finalized clock needs its own tint rule")
  assert.match(rule, /filter:\s*brightness\(0\) invert\(\.74\)/)
  const defaultRule = css.match(/\.chat-work-duration__icon\s*\{([^}]+)\}/)?.[1]
  assert.ok(defaultRule)
  assert.doesNotMatch(defaultRule, /filter:/, "Running icon must retain its original animation")
})

test("clock+duration is one item; time-to-copy equals copy-to-like equals like-to-dislike", () => {
  const component = readFileSync(new URL("../src/presentation/chat_container/work_duration.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("../src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  const rules = Object.fromEntries([
    "chat-work-duration__caption", "chat-work-duration__timing", "chat-work-duration__icon",
    "chat-work-duration__actions", "chat-work-duration__action",
  ].map(name => {
    const body = css.match(new RegExp(`\\.\\b${name}\\s*\\{([^}]+)\\}`))?.[1]
    assert.ok(body, `Missing ${name} styles`)
    return [name, body]
  }))
  const property = (name, key) => {
    const declarations = rules[name].replace(/\/\*[\s\S]*?\*\//g, "")
    const match = declarations.match(new RegExp(`(?:^|;)\\s*${key}:\\s*([^;]+);`))
    assert.ok(match, `${name} lacks ${key}`)
    return match[1].trim()
  }
  const pixels = (name, key) => Number.parseFloat(property(name, key))
  assert.match(component, /<span className="chat-work-duration__timing">[\s\S]*?<img className="chat-work-duration__icon"[\s\S]*?<span>\{sealed \? duration/)
  assert.equal(property("chat-work-duration__caption", "align-items"), "center")
  assert.equal(property("chat-work-duration__timing", "display"), "inline-flex")
  assert.equal(property("chat-work-duration__actions", "margin-left"), "0")
  assert.equal(property("chat-work-duration__action", "box-sizing"), "border-box")
  assert.equal(pixels("chat-work-duration__action", "width"),
    pixels("chat-work-duration__action", "height"))
  assert.equal(pixels("chat-work-duration__action", "width"),
    pixels("chat-work-duration__action", "padding") * 2 +
    pixels("chat-work-duration__icon", "width"))
  assert.equal(pixels("chat-work-duration__icon", "width"), 16)
  const iconSize = css.match(/\.chat-work-duration__action img\s*\{[^}]*width:\s*(\d+)px;[^}]*height:\s*(\d+)px;/)
  assert.ok(iconSize)
  assert.equal(Number(iconSize[1]), 16)
  assert.equal(Number(iconSize[2]), 16)
  const durationToCopy = pixels("chat-work-duration__caption", "gap") +
    pixels("chat-work-duration__action", "padding")
  const betweenIcons = pixels("chat-work-duration__action", "padding") * 2 +
    pixels("chat-work-duration__actions", "gap")
  assert.equal(durationToCopy, betweenIcons)
  assert.equal(durationToCopy, 12)
})

test("duration/action row is 6px closer to the preceding transcript row", () => {
  const css = readFileSync(new URL("../src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  const durationRule = css.match(/\.chat-work-duration\s*\{([^}]+)\}/)?.[1]
  assert.ok(durationRule)
  assert.match(durationRule, /padding:\s*0 0 30px;/)
  assert.match(css, /\.chat-work-duration__caption\s*\{[^}]*gap:\s*6px;/)
})

test("duration action buttons appear only after DB seal; copy and feedback use exact send identity", () => {
  const originalIconUrl = name => "data:image/svg+xml;base64," + readFileSync(
    new URL(`../src/presentation/chat_container/session_icons/${name}.svg`, import.meta.url),
  ).toString("base64")
  const script = [
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement,act} from "react"',
    'import {WorkDurationRow} from "./dist/presentation/chat_container/work_duration.js"',
    'const win=new Window();globalThis.window=win;globalThis.document=win.document',
    'globalThis.navigator=win.navigator;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host)',
    'const root=createRoot(host);const calls=[];const errors=[]',
    'const props={startAtMs:1000,endedAtMs:63000,sendId:"send-a",',
    ' onCopySession:async id=>{calls.push(["copy",id])},',
    ' onRateSession:async(id,rating)=>{calls.push(["rate",id,rating])},',
    ' onActionError:failure=>errors.push(String(failure))}',
    'await act(async()=>root.render(createElement(WorkDurationRow,{...props,finalized:false})))',
    'const pending={mode:host.querySelector(".chat-work-duration")?.dataset.durationMode,',
    ' actions:host.querySelectorAll("button").length,text:host.textContent}',
    'await act(async()=>root.render(createElement(WorkDurationRow,{...props,finalized:true})))',
    'const initial={mode:host.querySelector(".chat-work-duration")?.dataset.durationMode,',
    ' actions:host.querySelectorAll("button").length,text:host.textContent}',
    'const like=()=>host.querySelector(\'[aria-label="Thích phiên này"]\')',
    'const dislike=()=>host.querySelector(\'[aria-label="Không thích phiên này"]\')',
    'const copyButton=host.querySelector(\'[aria-label="Sao chép phiên"]\')',
    'const originalNodes=[copyButton,like(),dislike()]',
    'const originalCopySrc=copyButton.querySelector("img").getAttribute("src")',
    `const originalLikeFilled=${JSON.stringify(originalIconUrl("like-filled"))}`,
    `const originalDislikeFilled=${JSON.stringify(originalIconUrl("dislike-filled"))}`,
    'await act(async()=>{like().click();await Promise.resolve()})',
    'const unchangedAfterLike=[copyButton===host.querySelector(\'[aria-label="Sao chép phiên"]\'),',
    ' dislike()===originalNodes[2],copyButton.querySelector("img").getAttribute("src")===originalCopySrc]',
    'const afterLike=[like().getAttribute("aria-pressed"),dislike().getAttribute("aria-pressed"),',
    '  like().querySelector("img").getAttribute("src")===originalLikeFilled]',
    'await act(async()=>{dislike().click();await Promise.resolve()})',
    'const unchangedAfterDislike=[copyButton===host.querySelector(\'[aria-label="Sao chép phiên"]\'),',
    ' like()===originalNodes[1],copyButton.querySelector("img").getAttribute("src")===originalCopySrc]',
    'const afterDislike=[like().getAttribute("aria-pressed"),dislike().getAttribute("aria-pressed"),',
    ' dislike().querySelector("img").getAttribute("src")===originalDislikeFilled]',
    'await act(async()=>{dislike().click();await Promise.resolve()})',
    'const afterToggle=[like().getAttribute("aria-pressed"),dislike().getAttribute("aria-pressed")];',
    'await act(async()=>{host.querySelector(\'[aria-label="Sao chép phiên"]\').click();await Promise.resolve()})',
    'const copied=!!host.querySelector(\'[aria-label="Đã sao chép phiên"]\')',
    'await act(async()=>root.unmount());await win.happyDOM.close()',
    'console.log(JSON.stringify({pending,initial,afterLike,afterDislike,afterToggle,',
    ' unchangedAfterLike,unchangedAfterDislike,copied,calls,errors}))',
    'process.exit(0)',
  ].join("\n")
  const run = spawnSync("bun", ["-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
  })
  assert.equal(run.status, 0, run.stderr || run.error?.message)
  const result = JSON.parse(run.stdout)
  assert.deepEqual({ mode: result.pending.mode, actions: result.pending.actions }, {
    mode: "finalizing", actions: 0,
  })
  assert.match(result.pending.text, /Đang chốt phiên/)
  assert.equal(result.initial.mode, "finalized")
  assert.equal(result.initial.actions, 3)
  assert.doesNotMatch(result.initial.text, /Đã làm việc trong/)
  assert.deepEqual(result.afterLike, ["true", "false", true])
  assert.deepEqual(result.afterDislike, ["false", "true", true])
  assert.deepEqual(result.unchangedAfterLike, [true, true, true])
  assert.deepEqual(result.unchangedAfterDislike, [true, true, true])
  assert.deepEqual(result.afterToggle, ["false", "false"])
  assert.equal(result.copied, true)
  assert.deepEqual(result.calls, [
    ["rate", "send-a", "like"], ["rate", "send-a", "dislike"],
    ["rate", "send-a", null], ["copy", "send-a"],
  ])
  assert.deepEqual(result.errors, [])
})

test("pending copy or feedback never disables sibling icons or introduces a waiting cursor", () => {
  const source = readFileSync(new URL("../src/presentation/chat_container/work_duration.tsx", import.meta.url), "utf8")
  const css = readFileSync(new URL("../src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  assert.doesNotMatch(source, /setPending\(|disabled=\{pending|useState<"copy" \| "like"/)
  assert.doesNotMatch(css, /chat-work-duration__action:disabled|cursor:\s*progress/)
  assert.match(css, /chat-work-duration__action\s*\{[^}]*cursor:\s*pointer;/)
  assert.match(source, /const copying = useRef\(false\)/)
  assert.match(source, /const ratingInFlight = useRef\(false\)/)
})

test("pending copy and rating leave all existing icon DOM nodes mounted and independently clickable", () => {
  const progressIcon = "data:image/svg+xml;base64," + readFileSync(new URL(
    "../src/presentation/chat_container/session_icons/12DotsScaleRotate.svg", import.meta.url))
    .toString("base64")
  const script = [
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement,act} from "react"',
    'import {WorkDurationRow} from "./dist/presentation/chat_container/work_duration.js"',
    'const win=new Window();globalThis.window=win;globalThis.document=win.document',
    'globalThis.navigator=win.navigator;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host)',
    'let finishCopy,finishRating;const events=[]',
    'const copying=new Promise(resolve=>{finishCopy=resolve})',
    'const rating=new Promise(resolve=>{finishRating=resolve})',
    'const root=createRoot(host);await act(async()=>root.render(createElement(WorkDurationRow,{',
    'startAtMs:1000,endedAtMs:61000,finalized:true,sendId:"send-a",',
    'onCopySession:async id=>{events.push(["copy",id]);await copying},',
    'onRateSession:async(id,value)=>{events.push(["rating",id,value]);await rating}',
    '})))',
    `const find=label=>host.querySelector('[aria-label="'+label+'"]')`,
    'const original=[find("Sao chép phiên"),find("Thích phiên này"),find("Không thích phiên này")]',
    'const sources=original.map(button=>button.querySelector("img").getAttribute("src"))',
    `const progressIcon=${JSON.stringify(progressIcon)}`,
    'await act(async()=>{original[0].click();await Promise.resolve()})',
    'const duringCopy={disabled:original.map(button=>button.disabled),',
    'nodes:original.map(button=>host.contains(button)),',
    'sources:original.map(button=>button.querySelector("img").getAttribute("src"))}',
    'await act(async()=>{original[1].click();await Promise.resolve()})',
    'const duringBoth={disabled:original.map(button=>button.disabled),',
    'nodes:original.map(button=>host.contains(button)),',
    'sources:original.map(button=>button.querySelector("img").getAttribute("src"))}',
    'finishRating();await act(async()=>{await Promise.resolve()})',
    'const afterRate={nodes:original.map(button=>host.contains(button)),',
    'like:original[1].getAttribute("aria-pressed"),',
    'other:original[2].getAttribute("aria-pressed"),',
    'source:original[1].querySelector("img").getAttribute("src")}',
    'finishCopy();await act(async()=>{await Promise.resolve()})',
    'const afterCopy=host.contains(original[0])&&!!host.querySelector(\x27[aria-label="Đã sao chép phiên"]\x27)',
    'const afterCopySource=original[0].querySelector("img").getAttribute("src")',
    'await act(async()=>root.unmount());await win.happyDOM.close()',
    'console.log(JSON.stringify({sources,duringCopy,duringBoth,afterRate,afterCopy,afterCopySource,events}))',
    'process.exit(0)',
  ].join("\n")
  const run = spawnSync("bun", ["-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
  })
  assert.equal(run.status, 0, run.stderr || run.error?.message)
  const result = JSON.parse(run.stdout)
  assert.deepEqual(result.duringCopy.disabled, [false, false, false])
  assert.deepEqual(result.duringCopy.nodes, [true, true, true])
  assert.deepEqual(result.duringCopy.sources, [progressIcon, result.sources[1], result.sources[2]])
  assert.deepEqual(result.duringBoth.disabled, [false, false, false])
  assert.deepEqual(result.duringBoth.nodes, [true, true, true])
  // Only the clicked controls show a spinner while their respective DB or
  // clipboard operations are still unresolved. Unrelated Dislike stays put.
  assert.equal(result.duringBoth.sources[0], progressIcon)
  assert.equal(result.duringBoth.sources[2], result.sources[2])
  assert.equal(result.duringBoth.sources[1], progressIcon)
  assert.deepEqual(result.afterRate.nodes, [true, true, true])
  assert.equal(result.afterRate.like, "true")
  assert.equal(result.afterRate.other, "false")
  assert.equal(result.afterRate.source, "data:image/svg+xml;base64," + readFileSync(
    new URL("../src/presentation/chat_container/session_icons/like-filled.svg", import.meta.url),
  ).toString("base64"))
  assert.equal(result.afterCopy, true)
  assert.equal(result.afterCopySource, result.sources[0])
  assert.deepEqual(result.events, [["copy", "send-a"], ["rating", "send-a", "like"]])
})
