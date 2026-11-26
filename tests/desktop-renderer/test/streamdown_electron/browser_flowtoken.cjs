const { app, BrowserWindow } = require('electron')
const { resolve } = require('node:path')

const audit = process.env.HH_STREAMDOWN_AUDIT
if (!audit) throw Error('Missing Streamdown Electron fixture path')
app.setPath('userData', resolve(audit, 'flowtoken-profile'))
app.disableHardwareAcceleration()

void (async () => {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 1000, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      offscreen: true, backgroundThrottling: false } })
  try {
    await win.loadFile(resolve(audit, 'index.html'))
    const wait = ms => new Promise(done => setTimeout(done, ms))
    for (let i = 0; i < 100; i++) {
      if (await win.webContents.executeJavaScript('Boolean(window.streamdownProbe?.ready)')) break
      await wait(30)
    }
    const result = await win.webContents.executeJavaScript(`new Promise(resolve => {
      const row = document.querySelector('[data-row-id="stream"]');
      const wrapper = row.querySelector('[data-markdown-renderer="streamdown"]');
      const strong = row.querySelector('[data-streamdown="strong"]');
      const samples = [];
      const words = [' và lớn', ' lên', ' trong', ' một', ' phiên', ' đang', ' stream.'];
      let text = 'Đoạn **ổn định**.\\n\\nNội dung đang tới';
      const tick = async (word) => {
        text += word;
        window.streamdownProbe.append(text);
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const spans = [...row.querySelectorAll('[data-sd-animate]')];
        const current = spans.filter(span => span.textContent.trim() === word.trim());
        samples.push({word, matches:current.map(span => ({duration:getComputedStyle(span).animationDuration,
          inlineDuration:span.style.getPropertyValue('--sd-duration'),
          opacity:getComputedStyle(span).opacity,
          state:span.getAnimations().map(animation => animation.playState)}))});
      };
      (async () => {
        for (const word of words) await tick(word);
        const span = row.querySelector('[data-sd-animate]');
        const live = { sameRenderer: wrapper === row.querySelector('[data-markdown-renderer="streamdown"]'),
          sameStrong: strong === row.querySelector('[data-streamdown="strong"]'),
          animation: span && getComputedStyle(span).animationName,
          duration: span && getComputedStyle(span).animationDuration };
        window.streamdownProbe.think('Đang nhận token suy luận, thêm một đoạn mới');
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const thinking = document.querySelector('[data-row-id="thought-running"] .chat-thinking__token-fade');
        const thinkingFade = thinking && {animation:getComputedStyle(thinking).animationName,
          duration:getComputedStyle(thinking).animationDuration,
          state:thinking.getAnimations().map(animation => animation.playState)};
        // A live snapshot-only provider must still animate tokens after the
        // one-shot first-paint fade window (it supplies no tokenStream frame).
        await new Promise(done => setTimeout(done, 500));
        window.streamdownProbe.snapshot('Ảnh chụp ban đầu tiếp tục nhận chữ mới');
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const snapshotRow = document.querySelector('[data-row-id="snapshot-live"]');
        const snapshotTail = [...snapshotRow.querySelectorAll('[data-sd-animate]')]
          .filter(span => span.textContent.includes('mới')).at(-1);
        const snapshotFade = snapshotTail && {duration:getComputedStyle(snapshotTail).animationDuration,
          state:snapshotTail.getAnimations().map(animation => animation.playState)};
        window.streamdownProbe.finish(text);
        setTimeout(() => resolve({live, samples, thinkingFade, snapshotFade, done: {
          sameRenderer: wrapper === row.querySelector('[data-markdown-renderer="streamdown"]'),
          sameStrong: strong === row.querySelector('[data-streamdown="strong"]'),
          animationStates: [...row.querySelectorAll('[data-sd-animate]')]
            .flatMap(element => element.getAnimations().map(animation => animation.playState)),
          text: row.textContent.includes('đang stream.')
        }}), 650);
      })().catch(error => resolve({failure:String(error)}));
    })`)
    console.log('FlowToken per-token samples:', JSON.stringify(result.samples ?? result.failure))
    if (!result.live.sameRenderer || !result.live.sameStrong ||
      result.live.animation !== 'ft-fadeIn' || result.live.duration !== '0.4s' ||
      result.samples.filter(sample => sample.matches.some(span => span.duration === '0.4s'
        && span.state.includes('running'))).length < 4 ||
      result.thinkingFade?.animation !== 'ft-fadeIn' || result.thinkingFade?.duration !== '0.4s' ||
      !result.thinkingFade?.state.includes('running') ||
      result.snapshotFade?.duration !== '0.4s' || !result.snapshotFade?.state.includes('running') ||
      !result.done.sameRenderer || !result.done.sameStrong ||
      result.done.animationStates.includes('running') || !result.done.text) {
      throw Error('Streamdown/FlowToken regression: ' + JSON.stringify(result))
    }
    console.log('Streamdown + FlowToken Electron:', JSON.stringify(result))
    app.exit(0)
  } catch (error) {
    console.error(error)
    app.exit(1)
  } finally { win.destroy() }
})().catch(error => { console.error(error); app.exit(1) })
