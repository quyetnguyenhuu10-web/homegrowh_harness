import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const webStyles = readFileSync(new URL("../src/presentation/tools/web/styles.css", import.meta.url), "utf8")

function renderExamples() {
  // The SDK ships CSS side-effect imports; Bun supports them in server-rendered module tests.
  const result = spawnSync("bun", ["-e", `
    import { renderToStaticMarkup } from "react-dom/server"
    import { web } from "./dist/presentation/tools/web/render_web.js"
    import { renderTool } from "./dist/presentation/chat_container/container.public.js"
    import { setLocale } from "./dist/i18n/locale.shared_leaf.js"
    const query = "a very long web query with many words and punctuation & <unsafe>"
    const url = "https://example.org/really/long/path/with%20spaces?key=a%26b&tracking=long-value"
    const result = { action: "search", query, engine: "bing", engines: ["bing"], results: [
      { title: "Result", url: "https://example.org/result", snippet: "excerpt", engine: "bing" }
    ] }
    const fetched = { action: "fetch", url, finalUrl: url, title: "Fetched", mime: "text/html",
      bytes: 123, format: "text", content: "unique page body hidden from UI", links: [] }
    const search = renderToStaticMarkup(web("search", query, result))
    const fetch = renderToStaticMarkup(web("fetch", url, fetched))
    const unsafe = renderToStaticMarkup(web("fetch", "javascript:alert(1)", fetched))
    const pending = renderToStaticMarkup(web("search", query, null, "running"))
    const emptySearch = renderToStaticMarkup(web("search", query, { ...result, results: [] }))
    const missingResult = renderToStaticMarkup(web("search", query, null))
    setLocale("en")
    const searchEn = renderToStaticMarkup(web("search", query, result))
    const multipleSearchEn = renderToStaticMarkup(web("search", query,
      { ...result, results: [...result.results, ...result.results] }))
    const pendingEn = renderToStaticMarkup(web("search", query, null, "running"))
    setLocale("vi")
    const vnexpressQuery = "tin nóng nổi bật vnexpress hôm nay"
    const vnexpress = renderToStaticMarkup(web("search", vnexpressQuery,
      { ...result, query: vnexpressQuery, results: Array(8).fill(result.results[0]) }))
    const combinedFetch = renderToStaticMarkup(renderTool("web",
      { action: "fetch", target: url, result: fetched, success: true }))
    const independentFetch = renderToStaticMarkup(renderTool("webfetch",
      { action: "fetch", target: url, result: fetched, success: true }))
    process.stdout.write(JSON.stringify({ search, fetch, unsafe, pending, emptySearch, missingResult, searchEn, multipleSearchEn, vnexpress, pendingEn, combinedFetch, independentFetch }))
    process.exit(0)
  `], { cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  return JSON.parse(result.stdout)
}

test("Web Search places the keyword between its prefix and result count; Web Read has no chevron", () => {
  const { search, fetch, pending } = renderExamples()
  assert.match(search, /web-tool__copy/)
  assert.match(search, /Tìm từ khoá<\/span><span class="tool-subject web-search-tool__query"/)
  assert.match(search, /<span class="web-search-tool__count">được 1 kết quả<\/span>/)
  assert.match(search, /class="tool-subject web-search-tool__query" title="a very long web query/)
  assert.doesNotMatch(search, /web-search-tool__quote|[“”]/)
  assert.match(search, /many words and punctuation &amp; &lt;unsafe&gt;/)
  assert.doesNotMatch(search, /\(tìm thấy 1 kết quả\)/)
  assert.match(pending, /many words and punctuation &amp; &lt;unsafe&gt;/)
  assert.doesNotMatch(search, /excerpt|https:\/\/example\.org\/result/)
  assert.match(fetch, /web-tool__copy/)
  assert.match(fetch, /href="https:\/\/example\.org\/really\/long\/path/)
  assert.match(fetch, /tracking=long-value/)
  assert.match(fetch, /rel="noopener noreferrer"/)
  assert.doesNotMatch(fetch, /unique page body hidden from UI|Fetched/)
  for (const html of [search, fetch, pending]) {
    assert.doesNotMatch(html, /web-tool__chevron|web-tool__toggle|tool-expanded|web-tool__details|aria-expanded|aria-controls/)
    assert.doesNotMatch(html, /<button\b/)
  }
})

test("search completion places the localized result count after the query", () => {
  const { search, searchEn, multipleSearchEn, vnexpress, emptySearch, pending, pendingEn, missingResult } = renderExamples()
  assert.match(vnexpress, /Tìm từ khoá<\/span><span class="tool-subject web-search-tool__query" title="tin nóng nổi bật vnexpress hôm nay">tin nóng nổi bật vnexpress hôm nay<\/span><span class="web-search-tool__count">được 8 kết quả<\/span>/)
  assert.match(search, /Tìm từ khoá<\/span><span class="tool-subject web-search-tool__query"[^>]*>.*<\/span><span class="web-search-tool__count">được 1 kết quả<\/span>/)
  assert.match(searchEn, /Search keyword<\/span><span class="tool-subject web-search-tool__query"[^>]*>.*<\/span><span class="web-search-tool__count">found 1 result<\/span>/)
  assert.match(multipleSearchEn, /found 2 results<\/span>/)
  assert.match(emptySearch, /được 0 kết quả<\/span>/)
  for (const completed of [search, searchEn, multipleSearchEn, emptySearch]) {
    assert.match(completed, /class="tool-subject web-search-tool__query" title="a very long web query/)
    assert.doesNotMatch(completed, /web-search-tool__quote|[“”]/)
    assert.match(completed, /many words and punctuation &amp; &lt;unsafe&gt;/)
    assert.doesNotMatch(completed, /\(.*(?:found|tìm thấy).*\)/)
  }
  for (const incomplete of [pending, pendingEn, missingResult]) {
    assert.match(incomplete, /class="tool-subject web-search-tool__query" title="a very long web query/)
    assert.doesNotMatch(incomplete, /web-search-tool__quote|[“”]/)
    assert.match(incomplete, /a very long web query/)
    assert.doesNotMatch(incomplete, /web-search-tool__count/)
  }
  assert.match(pending, /Đang tìm từ khoá<\/span>/)
  assert.match(pendingEn, /Searching for keyword<\/span>/)
  assert.match(missingResult, /Tìm từ khoá<\/span>/)
})

test("BookOpenGlobe icon appears only for fetch inside web, never standalone webfetch", () => {
  const { search, combinedFetch, independentFetch } = renderExamples()
  assert.match(combinedFetch, /data-tool-icon="book-open-globe"/)
  assert.match(combinedFetch, /M18 4\.5v5\.757/)
  assert.match(combinedFetch, /M13\.01 14c/)
  assert.match(independentFetch, /data-tool-icon="globe"/)
  assert.doesNotMatch(independentFetch, /book-open-globe|M18 4\.5v5\.757/)
  assert.match(search, /data-tool-icon="globe"/)
})

test("fetch URL remains safe and clickable only for http(s)", () => {
  const { fetch, unsafe } = renderExamples()
  assert.match(fetch, /<a class="tool-subject web-fetch-tool__link"/)
  assert.match(unsafe, /javascript:alert\(1\)/)
  assert.doesNotMatch(unsafe, /href="javascript:/)
  assert.doesNotMatch(unsafe, /<button\b|web-tool__chevron/)
})

test("search and fetch titles stay on one line, fetch URL ellipsizes without chevron", () => {
  assert.match(webStyles, /\.web-tool \.web-tool__copy[\s\S]*white-space:\s*normal/)
  assert.match(webStyles, /\.web-tool \.web-tool__copy[\s\S]*overflow-wrap:\s*anywhere/)
  assert.match(webStyles, /\.web-tool__copy \.tool-subject[\s\S]*display:\s*inline/)
  assert.match(webStyles, /\.web-tool__copy \.tool-subject[\s\S]*text-overflow:\s*clip/)
  assert.match(webStyles, /\.web-search-tool \.web-tool__copy\s*\{[^}]*display:\s*flex/)
  assert.match(webStyles, /\.web-search-tool \.web-tool__copy \.tool-title\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/)
  assert.match(webStyles, /\.web-search-tool \.web-tool__copy \.web-search-tool__query\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*color:\s*var\(--chat-web-keyword-color, inherit\)/)
  assert.match(webStyles, /\.web-search-tool \.web-tool__copy \.web-search-tool__count\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/)
  assert.match(webStyles, /-webkit-text-fill-color:\s*var\(--chat-web-keyword-color, inherit\)/)
  assert.match(webStyles, /\.web-fetch-tool \.web-tool__copy\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*white-space:\s*nowrap;/)
  assert.match(webStyles, /\.web-fetch-tool \.web-tool__copy \.tool-title\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/)
  assert.match(webStyles, /\.web-fetch-tool \.web-tool__copy \.tool-subject\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/)
  assert.doesNotMatch(webStyles, /web-search-tool__quote|web-search-tool__keyword/)
  assert.doesNotMatch(webStyles, /web-tool__chevron|web-tool__toggle/)
})
