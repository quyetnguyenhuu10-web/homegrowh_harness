const { app, BrowserWindow } = require("electron")
const { resolve } = require("node:path")
const { writeFileSync } = require("node:fs")
const audit = process.env.HH_STREAMDOWN_AUDIT
if (!audit) throw Error("Missing Streamdown Electron audit directory")
app.setPath("userData", resolve(audit, "profile"))
app.disableHardwareAcceleration()

const wait = ms => new Promise(done => setTimeout(done, ms))
void (async () => {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, offscreen: true } })
  try {
    const downloads = []
    win.webContents.session.on('will-download',(event,item) => {
      downloads.push(item.getFilename())
      event.preventDefault() // No test artifacts in the user Downloads folder.
    })
    win.webContents.on("console-message", event => {
      if (event.level === "error") console.error("RENDERER:", event.message)
    })
    await win.loadFile(resolve(audit, "index.html"))
    let ready = false
    for (let attempt = 0; attempt < 120; attempt++) {
      ready = await win.webContents.executeJavaScript(`Boolean(window.streamdownProbe?.ready
        && document.querySelector('[data-row-id="chart"] [data-chart-state="ready"]')
        && document.querySelector('[data-row-id="code"] [data-streamdown="code-block"]'))`)
      if (ready) break
      await wait(50)
    }
    if (!ready) throw Error("Streamdown fixture never mounted Markdown, code, and chart")
    await wait(1200) // allow lazy Mermaid/Shiki chunks to hydrate before inspection
    const initial = await win.webContents.executeJavaScript(`(() => {
      const select = selector => document.querySelector(selector)
      const css = selector => getComputedStyle(select(selector))
      const root = '.hh-chat-container'
      const code = '[data-row-id="code"] [data-streamdown="code-block"]'
      const table = '[data-row-id="markdown"] [data-streamdown="table-wrapper"]'
      const chart = '[data-row-id="chart"] [data-chart-state="ready"]'
      const state = {
        background: css(root).backgroundColor,
        codeBackground: css(code).backgroundColor,
        codeCornerRadius:css(code).borderTopLeftRadius,
        codeClipping:css(code).overflow,
        tableBackground: css(table).backgroundColor,
        codeBodyBackground: css('[data-row-id="code"] [data-streamdown="code-block-body"]').backgroundColor,
        codeBodyBottomRadius:css('[data-row-id="code"] [data-streamdown="code-block-body"]').borderBottomLeftRadius,
        codeBodyBottomBorder:css('[data-row-id="code"] [data-streamdown="code-block-body"]').borderBottomColor,
        codeBodyBorderWidth:css('[data-row-id="code"] [data-streamdown="code-block-body"]').borderWidth,
        tableBodyBackground: css('[data-row-id="markdown"] [data-streamdown="table-wrapper"] > div:last-child').backgroundColor,
        chartBackground: css(chart).backgroundColor,
        fontSize: css(root).fontSize,
        mathRendered: !!select('.katex'),
        codeCopy: !!select('[data-streamdown="code-block-copy-button"]'),
        tableFullscreen: !!select('[data-streamdown="table-wrapper"] button[title="View fullscreen"]'),
        chartSvg: !!select(chart + ' svg'),
        listMarker: css('[data-streamdown="unordered-list"]').listStyleType,
        codeActionsPosition: getComputedStyle(select('[data-streamdown="code-block-actions"]').parentElement).position,
        codePre: (() => { const element = select(code+' pre'), style=getComputedStyle(element);
          return {margin:style.margin,border:style.border,padding:style.padding,font:style.fontSize} })(),
        codeActionsAlignment:(()=>{const h=select('[data-row-id="code"] [data-streamdown="code-block-header"]').getBoundingClientRect();
          const a=select('[data-row-id="code"] [data-streamdown="code-block-actions"] button').getBoundingClientRect();
          return Math.abs((h.top+h.bottom)/2-(a.top+a.bottom)/2)})(),
        tableActionsAlignment:(()=>{const h=select('[data-row-id="markdown"] [data-streamdown="table-wrapper"] > div:first-child').getBoundingClientRect();
          const a=select('[data-row-id="markdown"] [data-streamdown="table-wrapper"] button').getBoundingClientRect();
          return Math.abs((h.top+h.bottom)/2-(a.top+a.bottom)/2)})(),
        codeFont:css('[data-row-id="code"] [data-streamdown="code-block-body"] code').fontFamily,
        codeFontSize:css('[data-row-id="code"] [data-streamdown="code-block-body"] code').fontSize,
        tableFont:css('[data-row-id="markdown"] [data-streamdown="table"] td').fontFamily,
        tableFontSize:css('[data-row-id="markdown"] [data-streamdown="table"] td').fontSize,
        mermaidLoaded: !!select('[data-row-id="mermaid"] [data-streamdown="mermaid-block"]'),
        mermaidTags: [...select('[data-row-id="mermaid"]').querySelectorAll('[data-streamdown]')]
          .map(element => element.getAttribute('data-streamdown')),
        mermaidText: select('[data-row-id="mermaid"]').textContent.slice(0, 250),
        codeLanguage:select('[data-row-id="code"] [data-streamdown="code-block-header"] span').textContent,
        shellLanguage:select('[data-row-id="scroll-code"] [data-streamdown="code-block-header"] span').textContent,
        mermaidLanguage:select('[data-row-id="mermaid"] [data-streamdown="mermaid-block"] > div:first-child span').textContent,
        mermaidSurface:(()=>{const root=select('[data-row-id="mermaid"] [data-streamdown="mermaid-block"]');
          const body=root.lastElementChild; const header=root.firstElementChild;
          const outer=getComputedStyle(root),inner=getComputedStyle(body),head=getComputedStyle(header);
          const actions=getComputedStyle(root.querySelector('[data-streamdown="mermaid-block-actions"]'));
          return {bg:outer.backgroundColor,border:outer.borderWidth,padding:outer.padding,
            bodyBg:inner.backgroundColor,bodyBorder:inner.borderWidth,bodyRadius:inner.borderRadius,
            headerBg:head.backgroundColor,actionsBg:actions.backgroundColor,actionsBorder:actions.borderWidth}
        })(),
      }
      return state
    })()`)
    if (initial.background !== "rgb(16, 16, 16)"
      || initial.codeBackground !== "rgb(25, 25, 25)"
      || initial.codeCornerRadius !== "8px"
      || initial.codeClipping !== "clip"
      || initial.tableBackground !== "rgba(0, 0, 0, 0)"
      || initial.codeBodyBackground !== "rgb(25, 25, 25)"
      || initial.codeBodyBackground === initial.background
      || initial.codeBodyBottomRadius !== "0px"
      || initial.codeBodyBorderWidth !== "0px"
      || initial.tableBodyBackground !== "rgb(25, 25, 25)"
      || initial.chartBackground !== "rgb(32, 32, 32)"
      || initial.listMarker !== "disc" || !initial.mathRendered || !initial.codeCopy
      || !initial.tableFullscreen || !initial.chartSvg || !initial.mermaidLoaded
      || initial.codeActionsPosition !== "absolute"
      || initial.codeFontSize !== "12.75px" || initial.tableFontSize !== initial.fontSize
      || initial.codeLanguage !== "TypeScript" || initial.shellLanguage !== "PowerShell"
      || initial.mermaidLanguage !== "Mermaid"
      || initial.mermaidSurface.bg !== "rgb(25, 25, 25)"
      || initial.mermaidSurface.border !== "0px"
      || initial.mermaidSurface.padding !== "0px"
      || initial.mermaidSurface.bodyBorder !== "0px"
      || initial.mermaidSurface.bodyRadius !== "0px"
      || initial.mermaidSurface.bodyBg !== "rgb(25, 25, 25)"
      || initial.mermaidSurface.headerBg !== "rgb(25, 25, 25)"
      || initial.mermaidSurface.actionsBg !== "rgba(0, 0, 0, 0)"
      || initial.mermaidSurface.actionsBorder !== "0px")
      throw Error("Streamdown renderer has missing neutral styles/features: " + JSON.stringify(initial))
    if (initial.codePre.margin !== '0px' || !initial.codePre.border.startsWith('0px') ||
      initial.codePre.font !== "12.75px")
      throw Error('Code block retains an unwanted nested frame: '+JSON.stringify(initial.codePre))
    if(initial.codeActionsAlignment>2||initial.tableActionsAlignment>2)
      throw Error('Native code/table header icons are not vertically centered: '+JSON.stringify({
        code:initial.codeActionsAlignment,table:initial.tableActionsAlignment}))
    await win.webContents.debugger.attach("1.3")
    const inspect = source => win.webContents.executeJavaScript(source)
    async function hoverProbe(row, trigger, title, streaming) {
      const source = selector => `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        const style = getComputedStyle(element);
        return { color:style.color, fill:style.webkitTextFillColor,
          animation:style.animationName, play:style.animationPlayState };
      })()`
      await inspect(`document.querySelector(${JSON.stringify(trigger)}).scrollIntoView({block:'center'})`)
      await wait(90)
      const normal = await inspect(source(title))
      const point = await inspect(`(() => {
        const r=document.querySelector(${JSON.stringify(trigger)}).getBoundingClientRect();
        return {x:r.left+r.width/2,y:r.top+r.height/2};
      })()`)
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        {type:'mouseMoved',...point,button:'none'})
      await wait(120)
      const hovered = await inspect(source(title))
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        {type:'mouseMoved',x:8,y:14,button:'none'})
      await wait(120)
      const released = await inspect(source(title))
      const white = 'rgb(255, 255, 255)'
      if (hovered.fill !== white || hovered.color !== white
        || normal.fill === white || released.fill !== normal.fill
        || (streaming && (!normal.animation.includes('tool-heading-sweep')
          || !hovered.animation.includes('tool-heading-sweep')
          || !released.animation.includes('tool-heading-sweep'))))
        throw Error('Lost '+row+' hover state: '+JSON.stringify({normal,hovered,released}))
      return { row, normal, hovered, released }
    }
    const hover = [
      await hoverProbe('thinking-completed',
        '[data-row-id="thought-completed"] .chat-thinking__summary',
        '[data-row-id="thought-completed"] .chat-thinking__title',false),
      await hoverProbe('tool-statistics-completed',
        '[data-row-id="tools-completed"] .tool-group__statistics',
        '[data-row-id="tools-completed"] .tool-group__tool-counts',false),
      await hoverProbe('thinking-running',
        '[data-row-id="thought-running"] .chat-thinking__summary',
        '[data-row-id="thought-running"] .chat-thinking__title',true),
      await hoverProbe('tool-statistics-running',
        '[data-row-id="tools-running"] .tool-group__statistics',
        '[data-row-id="tools-running"] .tool-group__tool-counts',true),
    ]
    async function click(selector) {
      const rect = await inspect(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw Error('Button not found: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({block:'center', inline:'nearest'});
        return true;
      })()`)
      await wait(100)
      const position = await inspect(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) throw Error('Invisible button: ' + ${JSON.stringify(selector)});
        return {x: r.left + r.width/2, y: r.top + r.height/2};
      })()`)
      if (!rect || position.y < 0 || position.y >= win.getContentBounds().height)
        throw Error('Button outside viewport: ' + JSON.stringify(position))
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        {type:'mousePressed',...position,button:'left',clickCount:1})
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        {type:'mouseReleased',...position,button:'left',clickCount:1})
      await wait(120)
    }
    async function wheel(selector) {
      const before = await inspect(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({block:'center'});
        el.scrollTop = 0;
        return { max: el.scrollHeight-el.clientHeight, outer: document.querySelector('.chat-transcript').scrollTop };
      })()`)
      if (before.max <= 60) throw Error('No actual nested scroll overflow: '+JSON.stringify({selector,before}))
      await wait(100)
      const point = await inspect(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return {x:r.left+r.width/2,y:r.top+Math.min(r.height/2,120)};})()`)
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        {type:'mouseWheel',...point,deltaX:0,deltaY:170})
      await wait(260)
      const after = await inspect(`(() => ({ inner: document.querySelector(${JSON.stringify(selector)}).scrollTop,
        outer: document.querySelector('.chat-transcript').scrollTop }))()`)
      if (after.inner < 20 || Math.abs(after.outer-before.outer)>1)
        throw Error('Nested wheel scroll was stolen by transcript: '+JSON.stringify({selector,before,after,point}))
      return {max: before.max, inner: after.inner, outerStable: true}
    }
    const scrolling = {
      code: await wheel('[data-row-id="scroll-code"] [data-streamdown="code-block-body"]'),
      table: await wheel('[data-row-id="scroll-table"] [data-streamdown="table-wrapper"] > div:last-child'),
    }
    // The native Streamdown buttons must copy through the existing Host IPC
    // callback, report success (check mark) and return to Copy after 2s.
    const copyCodeSelector = '[data-row-id="scroll-code"] [data-streamdown="code-block-copy-button"]'
    const oldGlyph = await inspect(`document.querySelector(${JSON.stringify(copyCodeSelector)}).innerHTML`)
    await click(copyCodeSelector)
    const copied = await inspect(`(() => ({
      text: window.streamdownProbe.copied.at(-1),
      marked: !!document.querySelector('[data-row-id="scroll-code"] output[aria-live="polite"]'),
      glyph: document.querySelector(${JSON.stringify(copyCodeSelector)}).innerHTML,
    }))()`)
    if (!copied.text?.includes('Write-Output') || !copied.marked || copied.glyph === oldGlyph)
      throw Error('Code Copy failed to confirm with native check mark: '+JSON.stringify(copied))
    await wait(2100)
    const reset = await inspect(`(() => ({
      marked: !!document.querySelector('[data-row-id="scroll-code"] output[aria-live="polite"]'),
      glyph: document.querySelector(${JSON.stringify(copyCodeSelector)}).innerHTML,
    }))()`)
    if (reset.marked || reset.glyph !== oldGlyph)
      throw Error('Native code Copy failed to reset after timeout: '+JSON.stringify(reset))
    await click('[data-row-id="scroll-code"] button[title="Download file"]')
    if (!downloads.some(name => name.endsWith('.ps1') || name.endsWith('.txt')))
      throw Error('Native code download was not routed through Electron: '+JSON.stringify(downloads))
    await inspect(`document.querySelector('[data-row-id="scroll-code"] [data-streamdown="code-block"]').scrollIntoView({block:'center'})`)
    writeFileSync(resolve(audit,'streamdown-codeblock.png'),(await win.capturePage()).toPNG())
    await inspect(`document.querySelector('[data-row-id="code"] [data-streamdown="code-block"]').scrollIntoView({block:'center'})`)
    await wait(180)
    writeFileSync(resolve(audit,'streamdown-codeblock-corners.png'),(await win.capturePage()).toPNG())
    const tableCopySelector='[data-row-id="scroll-table"] button[title="Copy table"]'
    const oldTableGlyph=await inspect(`document.querySelector(${JSON.stringify(tableCopySelector)}).innerHTML`)
    await click('[data-row-id="scroll-table"] button[title="Copy table"]')
    await click('[data-row-id="scroll-table"] button[title="Copy table as Markdown"]')
    const tableCopied = await inspect(`window.streamdownProbe.copied.at(-1)`)
    if (!tableCopied.includes('Hàng số 40') || !tableCopied.includes('|'))
      throw Error('Table Copy dropdown failed: '+tableCopied.slice(0,100))
    const tableCheck=await inspect(`document.querySelector(${JSON.stringify(tableCopySelector)}).innerHTML`)
    if(tableCheck===oldTableGlyph)throw Error('Table native Copy failed to show check icon')
    await wait(2100)
    if(await inspect(`document.querySelector(${JSON.stringify(tableCopySelector)}).innerHTML`)!==oldTableGlyph)
      throw Error('Table native Copy failed to release check icon')
    await click('[data-row-id="scroll-table"] button[title="Download table"]')
    await click('[data-row-id="scroll-table"] button[title="Download table as CSV"]')
    if(!downloads.some(name=>name.endsWith('.csv')))
      throw Error('Native table download did not reach Electron: '+JSON.stringify(downloads))
    await inspect(`window.streamdownProbe.failCopy=true`)
    await click(copyCodeSelector)
    const failedCopy=await inspect(`(() => ({
      errorText:document.querySelector('.error-banner__summary')?.textContent,
      checked:!!document.querySelector('[data-row-id="scroll-code"] output[aria-live="polite"]'),
    }))()`)
    if(failedCopy.errorText!=='Sao chép thất bại'||failedCopy.checked)
      throw Error('Clipboard failure was swallowed or incorrectly marked success: '+JSON.stringify(failedCopy))
    await click('.error-banner__dismiss-button')
    await inspect(`window.streamdownProbe.failCopy=false`)
    await click('[data-row-id="scroll-table"] button[title="View fullscreen"]')
    const fullscreen = await inspect(`(() => {
      const modal = document.querySelector('[data-streamdown="table-fullscreen"]');
      return { exists:!!modal, bg:modal&&getComputedStyle(modal).backgroundColor,
        rows:modal?.querySelectorAll('tbody tr').length,
        bodyWidth:modal?.querySelector('table').getBoundingClientRect().width,
        viewportWidth:innerWidth,
        font:getComputedStyle(modal?.querySelector('table')).fontSize,
        composerCovered:!!document.elementFromPoint(innerWidth/2,innerHeight-30)?.closest('.chat-composer-dock'),
        top:modal.getBoundingClientRect().top,
        chatTop:document.querySelector('.hh-chat-container').getBoundingClientRect().top,
        closeTop:modal.querySelector('button[title="Exit fullscreen"]').getBoundingClientRect().top,
        modalPosition:getComputedStyle(modal).position,
        modalParent:modal.parentElement?.className,
      }
    })()`)
    if (!fullscreen.exists || fullscreen.bg === 'rgba(0, 0, 0, 0)' || fullscreen.rows !== 60
      || fullscreen.bodyWidth > fullscreen.viewportWidth || fullscreen.composerCovered
      || fullscreen.font !== initial.fontSize || fullscreen.top < 32
      || Math.abs(fullscreen.top-fullscreen.chatTop-52)>1 || fullscreen.closeTop < fullscreen.top+8)
      throw Error('Table fullscreen failed: '+JSON.stringify(fullscreen))
    writeFileSync(resolve(audit,'streamdown-table-fullscreen.png'),(await win.capturePage()).toPNG())
    await click('[data-streamdown="table-fullscreen"] button[title="Copy table"]')
    await click('[data-streamdown="table-fullscreen"] button[title="Copy table as CSV"]')
    const fullscreenCopy=await inspect(`window.streamdownProbe.copied.at(-1)`)
    if(!fullscreenCopy.includes('Hàng số 40') || !fullscreenCopy.includes(','))
      throw Error('Fullscreen table Copy CSV failed')
    await click('[data-streamdown="table-fullscreen"] button[title="Download table"]')
    await click('[data-streamdown="table-fullscreen"] button[title="Download table as Markdown"]')
    if(!downloads.some(name=>name.endsWith('.md')))
      throw Error('Fullscreen table Download Markdown failed: '+JSON.stringify(downloads))
    await click('[data-streamdown="table-fullscreen"] button[title="Exit fullscreen"]')
    if (await inspect(`!!document.querySelector('[data-streamdown="table-fullscreen"]')`))
      throw Error('Native table fullscreen did not close')
    await click('[data-row-id="scroll-table"] button[title="View fullscreen"]')
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{
      type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{
      type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    await wait(130)
    if (await inspect(`!!document.querySelector('[data-streamdown="table-fullscreen"]')`))
      throw Error('Escape did not exit Streamdown table fullscreen')
    const stream = await win.webContents.executeJavaScript(`new Promise(resolve => {
      const before = document.querySelector('[data-row-id="stream"] [data-streamdown="strong"]')
      window.streamdownProbe.append('Đoạn **ổn định**.\\n\\nNội dung đang tới và lớn lên.')
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const after = document.querySelector('[data-row-id="stream"] [data-streamdown="strong"]')
        resolve({ strongStillMounted: !!before && before === after,
          latestTextVisible: document.querySelector('[data-row-id="stream"]').textContent.includes('lớn lên.') })
      }))
    })`)
    if (!stream.strongStillMounted || !stream.latestTextVisible)
      throw Error("Streamdown incremental DOM regression: " + JSON.stringify(stream))
    const fade = await inspect(`(() => {
      const row = document.querySelector('[data-row-id="stream"]');
      const span = row.querySelector('[data-sd-animate]');
      return { renderer:row.querySelector('[data-markdown-renderer]')?.dataset.markdownRenderer,
        animation:span ? getComputedStyle(span).animationName : null,
        duration:span ? getComputedStyle(span).animationDuration : null };
    })()`)
    if (fade.renderer !== 'streamdown' || fade.animation !== 'ft-fadeIn' || fade.duration !== '0.4s')
      throw Error('Streamdown + FlowToken fade regression: '+JSON.stringify(fade))
    const completion = await inspect(`new Promise(resolve => {
      const row = document.querySelector('[data-row-id="stream"]');
      const wrapper = row.querySelector('[data-markdown-renderer="streamdown"]');
      const strong = row.querySelector('[data-streamdown="strong"]');
      window.streamdownProbe.finish('Đoạn **ổn định**.\\n\\nNội dung đang tới và lớn lên.');
      setTimeout(() => resolve({ sameRenderer:wrapper===row.querySelector('[data-markdown-renderer="streamdown"]'),
        strongMounted:strong===row.querySelector('[data-streamdown="strong"]'),
        noRunningFade:![...row.querySelectorAll('[data-sd-animate]')].some(element =>
          element.getAnimations().some(animation => animation.playState === 'running')) }),550);
    })`)
    if (!completion.sameRenderer || !completion.strongMounted || !completion.noRunningFade)
      throw Error('End-of-stream changed renderer or replayed fade: '+JSON.stringify(completion))
    console.log(JSON.stringify({ flowTokenFade:fade, streamCompletion:completion }))
    await win.webContents.executeJavaScript(`(() => {
      const viewport = document.querySelector('.chat-transcript');
      viewport.scrollTop = 0; viewport.dispatchEvent(new Event('scroll')); return true;
    })()`)
    await wait(300)
    writeFileSync(resolve(audit, "streamdown-electron-top.png"), (await win.capturePage()).toPNG())
    await win.webContents.executeJavaScript(`(() => {
      const viewport = document.querySelector('.chat-transcript');
      viewport.scrollTop = viewport.scrollHeight; viewport.dispatchEvent(new Event('scroll')); return true;
    })()`)
    await wait(300)
    writeFileSync(resolve(audit, "streamdown-electron-bottom.png"), (await win.capturePage()).toPNG())
    win.setContentSize(860, 720)
    await wait(500)
    const narrow = await win.webContents.executeJavaScript(`(() => {
      const container = document.querySelector('.chat-transcript')
      const chart = document.querySelector('[data-chart-state="ready"]')
      const mermaid = document.querySelector('[data-streamdown="mermaid-block"]')
      const code = document.querySelector('[data-streamdown="code-block"]')
      const width = element => Math.round(element.getBoundingClientRect().width)
      return { viewport: width(container), chart: width(chart), mermaid: width(mermaid), code: width(code),
        overflowX: container.scrollWidth - container.clientWidth }
    })()`)
    if (narrow.overflowX > 2 || narrow.chart > narrow.viewport
      || narrow.mermaid > narrow.viewport || narrow.code > narrow.viewport)
      throw Error("Native Streamdown overflow at narrow Electron viewport: " + JSON.stringify(narrow))
    writeFileSync(resolve(audit, "streamdown-electron-narrow.png"), (await win.capturePage()).toPNG())
    writeFileSync(resolve(audit, "result.json"), JSON.stringify({ initial, hover, scrolling, copied, reset, tableCopied: true, downloads, fullscreen, stream, narrow }, null, 2))
    console.log(JSON.stringify({ initial, hover, scrolling, copied:copied.marked, reset:!reset.marked, tableCopied:true, downloads, fullscreen, stream, narrow, screenshots: [resolve(audit, "streamdown-codeblock.png"), resolve(audit, "streamdown-table-fullscreen.png"),resolve(audit, "streamdown-electron-top.png"), resolve(audit, "streamdown-electron-bottom.png"), resolve(audit, "streamdown-electron-narrow.png")] }))
    app.exit(0)
  } catch (error) {
    console.error(error)
    app.exit(1)
  } finally {
    win.destroy()
  }
})().catch(error => { console.error(error); app.exit(1) })
