/* Real production React tree/client/file renderer in a DOM emulator; backend covered separately. */
const assert = require('node:assert/strict')
const { build } = require('esbuild')
const { Window } = require('happy-dom')
const { resolve } = require('node:path')
const root = resolve(__dirname, '..')
async function run() {
  const output = await build({
    stdin: { contents: `import {flushSync} from 'react-dom'; window.flushSync=flushSync;
      import './src/panel/index.tsx';`, resolveDir: root, sourcefile: 'fixture.tsx', loader: 'tsx' },
    absWorkingDir: root, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' },
  })
  const window = new Window({ url: 'http://127.0.0.1:8000', settings: { enableJavaScriptEvaluation: true } })
  const until = async (check, label) => { for (let i = 0; i < 600; i++) { if (check()) return; await new Promise(done => setTimeout(done, 10)) }; throw Error(label) }
  try {
    window.console = console
    window.document.write('<!doctype html><html><body><main id="root"></main></body></html>')
    const metadata = []
    window.addEventListener('hh:extension-tab-metadata', event => metadata.push(event.detail))
    let clipboard = '', clipboardFails = false
    window.navigator.clipboard.writeText = async value => {
      if (clipboardFails) throw Error('Clipboard permission denied')
      clipboard = value
    }
    let receive, registrations = 0, unregisters = 0, readyCalls = 0, repo = 'A', epoch = 1, revision = 0
    let hostOwnsView = true
    let pendingSlow, pendingOld, polling = 0, retryFailed = false
    const requests = []
    window.hostViewRegistry = { activateTabs(id) { assert.equal(id, 'open-file'); readyCalls++ },
      registerBuffer(id, callback) {
      assert.ok(hostOwnsView, 'Extension does not own a mounted view')
      assert.equal(id, 'open-file'); registrations++; receive = callback
      callback({ repositoryPath: repo })
      return () => { unregisters++; receive = null }
    } }
    let removedFolder = false
    const hiddenLongName = 'wide-directory-entry-'.repeat(40) + '.ts'
    const directory = path => path === 'folder' && removedFolder
      ? { path, children: [], missing: true }
      : ({ path, children: path ? [{ name: 'nested.ts', path: path + '/nested.ts', kind: 'file' }] : [
      { name: 'folder', path: 'folder', kind: 'directory' },
      { name: 'README.md', path: 'README.md', kind: 'file' },
      { name: 'binary.bin', path: 'binary.bin', kind: 'file' },
      { name: 'mixed.ts', path: 'mixed.ts', kind: 'file' },
      { name: 'retry.ts', path: 'retry.ts', kind: 'file' },
      { name: 'slow.ts', path: 'slow.ts', kind: 'file' },
      ...Array.from({ length: 5000 }, (_, i) => ({ name: `file${i}.ts`, path: `file${i}.ts`, kind: 'file' })),
      { name: hiddenLongName, path: hiddenLongName, kind: 'file' },
    ].filter(entry => !removedFolder || entry.path !== 'folder') })
    const response = value => new window.Response(JSON.stringify({ value, error: null }), { status: 200 })
    window.fetch = async (_url, options) => {
      const { operation, args } = JSON.parse(options.body); requests.push({ operation, args })
      if (operation === 'set_repository') { if (repo !== args.repositoryPath) epoch++; repo = args.repositoryPath; return response({ updated: true, revision: epoch }) }
      if (operation === 'status') return response({ name: repo, path: repo, epoch, revision })
      if (operation === 'directory') return response(directory(args.path))
      if (operation === 'release') return response({ released: true })
      if (operation === 'changes') { polling++; return response({ revision, reset: false,
        directories: args.since < revision ? removedFolder ? ['folder'] : [''] : [] }) }
      if (operation === 'file') {
        if (args.path === 'binary.bin') return response({ path: args.path, kind: 'binary', size: 4 })
        if (args.path === 'mixed.ts') return response({ path: args.path, kind: 'text', size: 30,
          content: 'export const readable = true;\n␀�', lossy: true })
        if (args.path === 'retry.ts' && !retryFailed) { retryFailed = true; throw Error('Transient file read failure') }
        if (args.path === 'slow.ts') return new Promise(done => { pendingSlow = () => done(response({ path: args.path, kind: 'text', content: 'STALE_SLOW', size: 10 })) })
        if (repo === 'A' && revision === 2) return new Promise(done => { pendingOld = () => done(response({ path: args.path, kind: 'text', content: 'STALE_REPO', size: 10 })) })
        return response({ path: args.path, kind: 'text', content: args.path.endsWith('.md') ? `# Repo ${repo}\n\n|A|B|\n|-|-|\n|1|2|\n\n$E=mc^2$\n\n${revision ? 'WATCHED' : 'INITIAL'}` : 'export const fresh = true', size: 20 })
      }
      throw Error('Unexpected request: ' + operation)
    }
    window.eval(output.outputFiles[0].text)
    // Host registration must be complete as soon as React commits the view.
    // A deferred passive effect can otherwise run only during root.unmount(),
    // after the Host has revoked this view's ownership.
    let registrationsAtCommit = null
    const commitObserver = new window.MutationObserver(() => {
      if (registrationsAtCommit === null && window.document.querySelector('.of-tabs'))
        registrationsAtCommit = registrations
    })
    commitObserver.observe(window.document.getElementById('root'), { childList: true, subtree: true })
    const dispose = window.hhOpenFileRuntime.mount(window.document.getElementById('root'), 'http://127.0.0.1:8000/token/')
    assert.equal(registrations, 1, 'initial React commit must register buffer before mount returns')
    assert.equal(readyCalls, 1, 'Host tab activation must complete before mount returns')
    // Model the Host changing its current/retained owner immediately after the
    // mount callback returns. Late React commits must not claim that view.
    hostOwnsView = false
    await until(() => window.document.querySelector('[role=treeitem]'), 'root did not load')
    commitObserver.disconnect()
    assert.equal(registrationsAtCommit, 1, 'Host buffer registered after React commit instead of during mount')
    assert.equal(registrations, 1)
    assert.equal(readyCalls, 1, 'async tab registration did not acknowledge listener readiness')
    assert.ok(window.document.querySelector('.of-toolbar .of-breadcrumb'), 'repository path breadcrumb missing')
    assert.ok(window.document.querySelector('.of-filter input[type=search]'), 'Git-style file filter missing')
    assert.equal(window.document.querySelector('.of-tree-title'), null, 'old independent tree title remains')
    await until(() => window.document.querySelector('.of-entry-icon')?.getAttribute('src')?.startsWith('data:image/svg+xml'), 'shared VS Code icons did not load')
    const filter = window.document.querySelector('.of-filter input')
    window.flushSync(() => { const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(filter, 'README'); filter.dispatchEvent(new window.Event('input', { bubbles: true })) })
    await until(() => !window.document.querySelector('[title="slow.ts"]'), 'file filter did not apply')
    window.flushSync(() => { const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(filter, ''); filter.dispatchEvent(new window.Event('input', { bubbles: true })) })
    await until(() => window.document.querySelector('[title="slow.ts"]'), 'file filter did not clear')
    assert.equal(requests.filter(item => item.operation === 'directory').length, 1, 'eager child enumeration')
    assert.ok(window.document.querySelectorAll('[role=treeitem]').length < 100, 'tree rows are not virtualized')
    assert.ok(!window.document.querySelector(`[title="${hiddenLongName}"]`), 'long row should remain unmounted')
    assert.ok(parseFloat(window.document.querySelector('.of-tree-content').style.width) > 1000,
      'horizontal extent must include long offscreen rows while virtualization stays active')
    const clickRow = name => { const row = [...window.document.querySelectorAll('[role=treeitem]')].find(item => item.textContent.includes(name)); assert.ok(row, 'missing ' + name); window.flushSync(() => row.click()) }
    clickRow('binary.bin')
    await until(() => window.document.querySelector('.of-unavailable'), 'binary placeholder missing')
    assert.equal(window.document.querySelector('.of-unavailable').textContent, 'File nhị phân không hỗ trợ xem văn bản.')
    assert.equal(window.document.querySelector('.of-unavailable').getAttribute('role'), 'status')
    const noSourceShortcut = new window.KeyboardEvent('keydown',
      { code: 'KeyZ', key: 'z', altKey: true, cancelable: true, bubbles: true })
    window.dispatchEvent(noSourceShortcut)
    assert.equal(noSourceShortcut.defaultPrevented, false, 'binary view must not capture Alt+Z')
    clickRow('mixed.ts')
    await until(() => window.document.querySelector('.of-pierre-code'), 'mixed text preview not rendered')
    assert.equal(window.document.querySelector('.of-text-warning'), null, 'mixed text must not display a warning')
    assert.equal(window.document.querySelector('.of-file-loading').dataset.active, 'false')
    clickRow('folder')
    await until(() => requests.some(item => item.operation === 'directory' && item.args.path === 'folder'), 'no lazy child load')
    await until(() => window.document.querySelector('[title="folder/nested.ts"]'), 'child did not render')
    clickRow('folder')
    await until(() => requests.some(item => item.operation === 'release' && item.args.path === 'folder'), 'collapse did not release')
    clickRow('slow.ts'); await until(() => pendingSlow, 'no slow file request')
    assert.ok(window.document.querySelector('.of-file-spinner'), 'pending file must show spinner')
    assert.equal(window.document.querySelector('.of-file-loading')?.textContent, '', 'loading must not display text')
    const pathScroller = window.document.querySelector('.of-breadcrumb')
    Object.defineProperty(pathScroller, 'scrollWidth', { configurable: true, value: 900 })
    Object.defineProperty(pathScroller, 'clientWidth', { configurable: true, value: 300 })
    pathScroller.scrollLeft = 0
    clickRow('README.md')
    assert.equal(pathScroller.scrollLeft, 900, 'opening a file must reveal the last path segment')
    pathScroller.scrollLeft = 200
    const wheel = (deltaY, extras = {}) => new window.WheelEvent('wheel',
      { deltaY, bubbles: true, cancelable: true, ...extras })
    const down = wheel(120)
    pathScroller.dispatchEvent(down)
    assert.equal(pathScroller.scrollLeft, 320, 'vertical wheel must scroll the path horizontally')
    assert.equal(down.defaultPrevented, true, 'handled wheel must not scroll the surrounding panel')
    const up = wheel(-2, { deltaMode: 1 })
    pathScroller.dispatchEvent(up)
    assert.equal(pathScroller.scrollLeft, 284, 'line-mode mouse wheel must scroll horizontally')
    const horizontal = wheel(90, { deltaX: 10 })
    pathScroller.dispatchEvent(horizontal)
    assert.equal(pathScroller.scrollLeft, 284, 'native horizontal trackpad input must not be remapped')
    assert.equal(horizontal.defaultPrevented, false)
    pathScroller.scrollLeft = 0
    const outside = wheel(-100)
    pathScroller.dispatchEvent(outside)
    assert.equal(outside.defaultPrevented, false, 'wheel at the boundary must pass to the surrounding panel')
    const permanentSpinner = window.document.querySelector('.of-file-spinner')
    assert.ok(permanentSpinner, 'file selection did not mount spinner')
    await until(() => window.document.querySelector('.of-markdown table'), 'GFM preview missing')
    assert.equal(window.document.querySelector('.of-status'), null,
      'file size / Source / Read only footer must not be rendered')
    assert.equal(window.document.querySelector('.of-file-spinner'), permanentSpinner,
      'spinner remounted between file fetch and Markdown renderer')
    assert.equal(window.document.querySelector('.of-file-loading').dataset.active, 'false',
      'spinner must be hidden once content is ready')
    assert.ok(window.document.querySelector('.katex'), 'math missing')
    assert.equal(window.document.querySelector('.of-toolbar .of-refresh'), null, 'header refresh must be removed')
    assert.equal(window.document.querySelector('.of-filebar'), null, 'duplicate file-name header must not exist')
    assert.ok(window.document.querySelector('.of-toolbar .of-breadcrumb .of-entry-icon'), 'file icon must be in the top breadcrumb')
    const breadcrumbParts = [...window.document.querySelectorAll('.of-breadcrumb .of-crumb')]
    assert.ok(breadcrumbParts.length >= 2, 'breadcrumb needs directory and opened file')
    assert.ok(breadcrumbParts.slice(0, -1).every(part => part.classList.contains('of-crumb--ancestor')),
      'leading path must have muted ancestor styling')
    assert.ok(breadcrumbParts.at(-1).classList.contains('of-crumb--file'), 'selected file must have highlighted styling')
    assert.ok(window.document.querySelector('.of-toolbar .of-source-toggle'), 'Markdown source toggle must remain in the only header')
    window.flushSync(() => window.document.querySelector('.of-source-toggle').click())
    await until(() => window.document.querySelector('.of-source-viewport .of-source-horizontal'),
      'fixed horizontal source scrollbar is missing')
    const pierre = window.document.querySelector('.of-pierre-code')
    await until(() => pierre?.shadowRoot?.querySelector('[data-code]'),
      'Pierre horizontal scroll owner was not rendered')
    const code = pierre.shadowRoot.querySelector('[data-code]')
    const scrollbar = window.document.querySelector('.of-source-horizontal')
    Object.defineProperty(pierre, 'clientWidth', { configurable: true, value: 400 })
    Object.defineProperty(code, 'clientWidth', { configurable: true, value: 400 })
    Object.defineProperty(code, 'scrollWidth', { configurable: true, value: 1400 })
    code.appendChild(window.document.createElement('span'))
    await until(() => scrollbar.hidden === false, 'long code line must show fixed scrollbar')
    assert.equal(scrollbar.firstElementChild.style.width, '1400px', 'horizontal track must include viewport width')
    scrollbar.scrollLeft = 100; scrollbar.dispatchEvent(new window.Event('scroll'))
    assert.equal(code.scrollLeft, 100, 'bottom scrollbar must scroll Pierre code')
    code.scrollLeft = 180; code.dispatchEvent(new window.Event('scroll'))
    assert.equal(scrollbar.scrollLeft, 180, 'scrolling Pierre code must update bottom bar')
    const toggleWrap = (extras = {}) => {
      const event = new window.KeyboardEvent('keydown',
        { code: 'KeyZ', key: 'z', altKey: true, cancelable: true, bubbles: true, ...extras })
      window.dispatchEvent(event)
      return event
    }
    assert.equal(window.document.querySelector('.of-source-viewport').dataset.wordWrap, 'false')
    pierre.scrollTop = 260
    const sourceViewport = window.document.querySelector('.of-source-viewport')
    const wrapped = toggleWrap()
    assert.equal(wrapped.defaultPrevented, true, 'Alt+Z must be handled by the selected source view')
    await until(() => window.document.querySelector('.of-source-viewport')?.dataset.wordWrap === 'true',
      'Alt+Z did not enable word wrap')
    await until(() => window.document.querySelector('.of-source-horizontal').hidden === true,
      'word wrap must hide the horizontal scrollbar')
    assert.equal(window.document.querySelector('.of-source-viewport'), sourceViewport, 'word wrap must retain the viewport')
    assert.equal(window.document.querySelector('.of-pierre-code'), pierre, 'word wrap must not remount Pierre')
    assert.equal(pierre.scrollTop, 260, 'word wrap must preserve the vertical scroll position')
    assert.equal(toggleWrap({ repeat: true }).defaultPrevented, false, 'key repeat must not retoggle word wrap')
    assert.equal(window.document.querySelector('.of-source-viewport').dataset.wordWrap, 'true')
    filter.focus()
    assert.equal(toggleWrap().defaultPrevented, false, 'Alt+Z must not intercept typing in the filter')
    assert.equal(window.document.querySelector('.of-source-viewport').dataset.wordWrap, 'true')
    filter.blur()
    toggleWrap()
    await until(() => window.document.querySelector('.of-source-viewport')?.dataset.wordWrap === 'false',
      'second Alt+Z did not restore horizontal scrolling')
    assert.equal(window.document.querySelector('.of-pierre-code'), pierre, 'restoring scroll must reuse the same Pierre instance')
    assert.equal(pierre.scrollTop, 260, 'restoring scroll must preserve the vertical scroll position')
    assert.equal(window.document.querySelector('.of-file-spinner'), permanentSpinner,
      'spinner remounted while lazy-loading Pierre code renderer')
    window.flushSync(() => window.document.querySelector('.of-source-toggle').click())
    await until(() => window.document.querySelector('.of-markdown table'), 'Markdown preview did not return')
    assert.equal(toggleWrap().defaultPrevented, false, 'Alt+Z must not intercept Markdown preview')
    assert.equal(window.document.querySelector('.of-file-spinner'), permanentSpinner,
      'spinner remounted when returning to Markdown renderer')
    assert.ok(window.document.querySelector('.of-toolbar .of-more'), 'menu must be at right of top path header')
    const toolbar = window.document.querySelector('.of-toolbar')
    const sidebarToggle = toolbar.querySelector('.of-tree-toggle')
    assert.ok(sidebarToggle, 'separate left sidebar toggle is missing')
    assert.equal(toolbar.lastElementChild, sidebarToggle, 'sidebar toggle must be right of three-dot menu')
    assert.equal(sidebarToggle.previousElementSibling.className, 'of-menu-anchor', 'sidebar toggle must immediately follow file menu')
    assert.ok(sidebarToggle.querySelector('svg path[d="M9 3v18"]'), 'Lucide PanelLeft divider missing')
    assert.equal(sidebarToggle.getAttribute('aria-pressed'), 'true')
    window.flushSync(() => sidebarToggle.click())
    assert.equal(window.document.querySelector('.of-body').dataset.treeVisible, 'false')
    assert.equal(sidebarToggle.getAttribute('aria-label'), 'Hiện cây thư mục')
    assert.ok(sidebarToggle.querySelector('path[d="m14 9 3 3-3 3"]'), 'left-sidebar open icon missing')
    window.flushSync(() => sidebarToggle.click())
    assert.equal(window.document.querySelector('.of-body').dataset.treeVisible, 'true')
    assert.equal(sidebarToggle.getAttribute('aria-label'), 'Ẩn cây thư mục')
    assert.ok(sidebarToggle.querySelector('path[d="m16 15-3-3 3-3"]'), 'left-sidebar close icon missing')
    const more = () => window.document.querySelector('.of-more')
    const menuItem = label => [...window.document.querySelectorAll('[role=menuitem]')].find(item => item.textContent === label)
    // Pointer hover must open without clicking or stealing keyboard focus.
    const focusBeforeHover = window.document.activeElement
    window.flushSync(() => more().dispatchEvent(new window.PointerEvent('pointerover', { bubbles: true })))
    await until(() => window.document.querySelector('[role=menu]'), 'hover did not open the file menu')
    assert.equal(window.document.activeElement, focusBeforeHover, 'hover stole keyboard focus')
    assert.deepEqual([...window.document.querySelectorAll('[role=menuitem]')].map(item => item.textContent), ['Làm mới', 'Sao chép', 'Sao chép đường dẫn'])
    assert.equal(metadata.at(-1).title, 'README.md')
    assert.ok(metadata.at(-1).faviconUrl.includes('file-icon.svg?name=README.md'))
    window.flushSync(() => more().click())
    window.flushSync(() => menuItem('Sao chép đường dẫn').click())
    await until(() => clipboard === 'A/README.md', 'copy absolute path failed')
    await until(() => window.document.querySelector('.of-notification.success'), 'copy path success banner missing')
    assert.equal(window.document.querySelector('.of-notification.success')?.textContent.includes('Đã sao chép đường dẫn'), true)
    window.flushSync(() => more().click()); window.flushSync(() => menuItem('Sao chép').click())
    await until(() => clipboard.startsWith('# Repo A'), 'copy contents failed')
    await until(() => window.document.querySelector('.of-notification.success')?.textContent.includes('Đã sao chép nội dung file'),
      'copy contents success banner missing')
    clipboardFails = true
    window.flushSync(() => more().click()); window.flushSync(() => menuItem('Sao chép đường dẫn').click())
    await until(() => window.document.querySelector('.of-notification.error'), 'clipboard rejection must show persistent error banner')
    const failure = window.document.querySelector('.of-notification.error')
    assert.ok(failure.textContent.includes('Clipboard permission denied'), 'original clipboard failure was not preserved')
    assert.ok(failure.querySelector('[aria-label="Xem chi tiết"]') && failure.querySelector('[aria-label="Đóng thông báo"]'),
      'Host-style banner controls are missing')
    await new Promise(done => setTimeout(done, 1700))
    assert.equal(window.document.querySelector('.of-notification.success'), null, 'copy success did not expire after 1500 ms')
    assert.ok(failure.isConnected, 'error banner was auto-dismissed')
    window.flushSync(() => failure.querySelector('[aria-label="Xem chi tiết"]').click())
    assert.ok(!failure.querySelector('.of-notification__details').hidden, 'Host-style details cannot expand')
    window.flushSync(() => failure.querySelector('[aria-label="Đóng thông báo"]').click())
    assert.equal(window.document.querySelector('.of-notification.error'), null, 'manual dismiss failed')
    clipboardFails = false
    window.flushSync(() => more().click()); more().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await until(() => !window.document.querySelector('[role=menu]'), 'Escape did not dismiss menu')
    pendingSlow(); await new Promise(done => setTimeout(done, 50))
    assert.ok(!window.document.body.textContent.includes('STALE_SLOW'), 'late selected file overwrote preview')
    revision = 1
    await until(() => window.document.body.textContent.includes('WATCHED'), 'selected file did not reload on watcher')
    assert.equal(window.document.querySelector('.of-file-spinner'), permanentSpinner,
      'watcher updates restarted spinner animation')
    const previousRepositoryCalls = requests.filter(item => item.operation === 'set_repository').length
    receive({ repositoryPath: 'A' })
    await new Promise(done => setTimeout(done, 35))
    assert.equal(requests.filter(item => item.operation === 'set_repository').length, previousRepositoryCalls,
      'same repository notification must not reinitialize the panel')
    assert.ok(window.document.querySelector('.of-markdown h1')?.textContent === 'Repo A',
      'selected file must survive right-panel hide/reopen repository notification')
    assert.equal(metadata.at(-1).title, 'README.md', 'reopening must keep the selected file tab title')
    revision = 2; await until(() => pendingOld, 'missing old repo read')
    receive({ repositoryPath: 'B' })
    await until(() => window.document.querySelector('.of-repo')?.textContent === 'B', 'repository buffer not applied')
    await until(() => window.document.querySelector('[title="README.md"]'), 'second repo directory missing')
    clickRow('README.md'); await until(() => window.document.querySelector('.of-markdown h1')?.textContent === 'Repo B', 'second repo preview missing')
    pendingOld(); await new Promise(done => setTimeout(done, 50))
    assert.ok(!window.document.body.textContent.includes('STALE_REPO'), 'stale repo result applied')
    assert.equal(registrations, 1, 'repository switch added another subscription')
    clickRow('retry.ts')
    await until(() => window.document.querySelector('.of-view .of-retry'), 'failed file did not show retry view')
    const retry = window.document.querySelector('.of-view .of-retry')
    assert.equal(retry.querySelector('p')?.textContent, 'Không thể hoàn thành thao tác')
    const retryButton = retry.querySelector('button')
    assert.equal(retryButton?.textContent, 'Thử lại')
    assert.equal(retryButton?.type, 'button')
    window.flushSync(() => retryButton.click())
    await until(() => window.document.querySelector('.of-source-viewport'), 'retry did not recover file content')
    assert.equal(window.document.querySelector('.of-view .of-retry'), null, 'retry view remained after success')
    // Host tab_mode=independent: each tab has a different file, renderer,
    // file tree and key. Switching is only visibility, X frees one page.
    const command = (key, action) => window.dispatchEvent(new window.CustomEvent(
      'hh:extension-tab-command', { detail: { extensionId: 'open-file', tabKey: key, action } }))
    const visiblePage = () => window.document.querySelector('.of-tab-instance:not([hidden])')
    const clickVisible = name => {
      const row = [...visiblePage().querySelectorAll('[role=treeitem]')].find(item => item.textContent.includes(name))
      assert.ok(row, 'missing file in active tab: ' + name)
      window.flushSync(() => row.click())
    }
    window.flushSync(() => command(11, 'activate'))
    await until(() => visiblePage()?.querySelector('[role=treeitem]'), 'first Host tab did not mount')
    clickVisible('README.md')
    await until(() => visiblePage()?.querySelector('.of-markdown h1')?.textContent === 'Repo B',
      'first tab did not render README')
    const firstPage = visiblePage()
    assert.ok(metadata.some(item => item.extensionId === 'open-file' && item.tabKey === 11 &&
      item.title === 'README.md'), 'first tab did not publish keyed metadata')
    window.flushSync(() => command(12, 'activate'))
    await until(() => visiblePage() !== firstPage && visiblePage()?.querySelector('[role=treeitem]'),
      'second Host tab did not mount')
    assert.equal(visiblePage().querySelector('.of-markdown'), null, 'second tab inherited first selection')
    clickVisible('slow.ts')
    await until(() => visiblePage()?.querySelector('.of-file-spinner'), 'second file load not started')
    pendingSlow()
    await until(() => visiblePage()?.querySelector('.of-source-viewport'), 'second file was not rendered')
    const secondPage = visiblePage()
    assert.ok(metadata.some(item => item.extensionId === 'open-file' && item.tabKey === 12 &&
      item.title === 'slow.ts'), 'second tab did not publish keyed metadata')
    window.flushSync(() => command(11, 'activate'))
    assert.equal(visiblePage(), firstPage, 'first tab was remounted on navigation')
    assert.equal(visiblePage().querySelector('.of-markdown h1')?.textContent, 'Repo B')
    window.flushSync(() => command(11, 'close'))
    await until(() => !firstPage.isConnected, 'X did not dispose the selected tab')
    window.flushSync(() => command(12, 'activate'))
    assert.equal(visiblePage(), secondPage, 'X on tab 11 evicted independent tab 12')
    assert.ok(visiblePage().querySelector('.of-source-viewport'), 'tab 12 lost its file')
    assert.equal(registrations, 1, 'multiple independent tabs registered duplicate Host buffers')
    clickVisible('folder')
    await until(() => visiblePage()?.querySelector('[title="folder/nested.ts"]'),
      'missing-folder regression did not expand its original tree row')
    clickVisible('nested.ts')
    await until(() => visiblePage()?.querySelector('.of-source-viewport'),
      'missing-folder regression did not select a child file')
    const priorErrors = visiblePage().querySelectorAll('.of-notification.error').length
    removedFolder = true
    revision++
    await until(() => !visiblePage()?.querySelector('[title="folder"]'),
      'removed directory stayed in the explorer after watch invalidation')
    await until(() => !!visiblePage()?.querySelector('.of-empty'),
      'removed parent directory left its deleted child file selected')
    assert.equal(visiblePage().querySelectorAll('.of-notification.error').length, priorErrors,
      'a deleted/renamed listed folder surfaced a spurious error banner')
    assert.ok(requests.some(item => item.operation === 'release' && item.args.path === 'folder' &&
      item.args.tabKey === 12), 'removed folder did not release its tab-specific watcher')
    window.flushSync(() => receive(null))
    await until(() => visiblePage()?.querySelector('.of-hint')?.textContent === 'Chưa chọn repository', 'cleared repository still shows stale files')
    assert.equal(visiblePage().querySelector('[role=treeitem]'), null)
    window.flushSync(() => receive({repositoryPath:'B'}))
    await until(() => visiblePage()?.querySelector('[role=treeitem]'), 'repository did not recover after clear')
    const before = polling
    window.flushSync(dispose)
    assert.equal(unregisters, 1)
    await new Promise(done => setTimeout(done, 1200))
    assert.equal(polling, before, 'poll timer survived dispose')
    assert.equal(window.document.getElementById('root').childElementCount, 0)
    // Close and reopen in the very same task. No deferred React commit may
    // register against the Host after the old view has lost its ownership.
    for (let n = 0; n < 2; n++) {
      hostOwnsView = true
      const closeNow = window.hhOpenFileRuntime.mount(window.document.getElementById('root'), 'http://127.0.0.1:8000/token/')
      assert.equal(registrations, n + 2, 'quick reopen failed to register synchronously')
      hostOwnsView = false
      closeNow()
      assert.equal(unregisters, n + 2, 'quick close leaked a Host repository subscription')
    }
    await new Promise(done => setTimeout(done, 30))
    assert.equal(registrations, 3, 'stale React commit registered after Host revoked ownership')
    assert.equal(window.document.getElementById('root').childElementCount, 0)
    console.log('PASS panel: active repo buffer, lazy/virtual tree, collapse release, GFM/math, watcher, stale file/repo fences and dispose (DOM emulator)')
  } finally { await window.happyDOM.abort() }
}
void run().catch(cause => { console.error(cause); process.exitCode = 1 })
