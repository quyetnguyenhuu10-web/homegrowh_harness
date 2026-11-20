/* Preview regression: confirming a queued message models native inclusion,
 * unlike removing it. The real Session/Host remains untouched. */
const assert = require("node:assert/strict")
const path = require("node:path")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 850, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname,
      "../../../plugins/chat-workspace/dist/production-web/index.html"),
    { query: { preview: "sandbox" } })
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const waitFor = async (fn, description, limit = 80) => {
        for (let i = 0; i < limit; i++) {
          const value = fn()
          if (value) return value
          await sleep(50)
        }
        throw Error("Timed out: " + description)
      }
      await waitFor(() => document.querySelector('[data-panel="queued-messages"]'), 'queue pill')
      document.querySelector('[data-panel="queued-messages"]').click()
      await waitFor(() => document.querySelectorAll('.composer-draft-queue__item').length === 12,
        'initial queued messages')
      const original = document.querySelector('[data-draft-id="demo-draft-1"] .composer-draft-queue__text')
        ?.textContent
      const first = document.querySelector('[data-draft-id="demo-draft-1"]')
      first.querySelector('[aria-label="Xác nhận gửi tin nhắn vào phiên"]').click()
      await waitFor(() => document.querySelector('[data-draft-id="demo-draft-1"]')
        ?.dataset.status === 'submitting', 'submitting transition')
      const submitting = document.querySelector('[data-draft-id="demo-draft-1"]')
      const inFlight = {
        status: submitting?.dataset.status,
        label: submitting?.querySelector('.composer-draft-queue__status')?.textContent,
        disabled: [...submitting.querySelectorAll('.composer-draft-queue__actions button')]
          .every(button => button.disabled),
        noEarlyBubble: !document.querySelector('[data-row-id="demo-draft-1"]'),
      }
      const duplicate = await window.desktop.request({
        method: 'confirm_draft', conversationId: 'sandbox', draftId: 'demo-draft-1',
      })
      await waitFor(() => document.querySelector('[data-row-id="demo-draft-1"]'),
        'native inclusion bubble')
      await waitFor(() => document.querySelector('[data-draft-id="demo-draft-1"][data-status="confirmed"]'),
        'visible native-proven receipt')
      const receipt = document.querySelector('[data-draft-id="demo-draft-1"]')
      const receiptVisible = {
        text: receipt.querySelector('.composer-draft-queue__status')?.textContent,
        actions: receipt.querySelectorAll('.composer-draft-queue__actions button').length,
      }
      await waitFor(() => !document.querySelector('[data-draft-id="demo-draft-1"]'),
        'confirmed receipt expires', 80)
      const confirmed = {
        remaining: document.querySelectorAll('.composer-draft-queue__item').length,
        bubbles: document.querySelectorAll('[data-row-id="demo-draft-1"]').length,
        bubbleText: document.querySelector('[data-row-id="demo-draft-1"] .user-bubble__text')
          ?.textContent,
        firstDraftGone: !document.querySelector('[data-draft-id="demo-draft-1"]'),
        unrelatedDraftStillQueued: !!document.querySelector('[data-draft-id="demo-draft-2"]'),
      }
      document.querySelector('[data-draft-id="demo-draft-2"] [aria-label="Xóa tin nhắn khỏi hàng đợi"]').click()
      await waitFor(() => !document.querySelector('[data-draft-id="demo-draft-2"]'),
        'remove without sending')
      const removed = {
        bubbleNotCreated: !document.querySelector('[data-row-id="demo-draft-2"]'),
        remaining: document.querySelectorAll('.composer-draft-queue__item').length,
      }
      const added = await window.desktop.request({
        method: 'queue_draft',
        input: { type: 'send', id: 'preview-new-draft', conversationId: 'sandbox',
          text: 'Tin nhắn nhập mới chờ xác nhận', items: {} },
      })
      await waitFor(() => document.querySelector('[data-draft-id="preview-new-draft"]'),
        'new draft received')
      document.querySelector('[data-draft-id="preview-new-draft"] [aria-label="Xác nhận gửi tin nhắn vào phiên"]').click()
      await waitFor(() => document.querySelector('[data-row-id="preview-new-draft"]'),
        'new draft included in transcript')
      return {
        original, inFlight, duplicate, receiptVisible, confirmed, removed, added,
        newBubbleText: document.querySelector('[data-row-id="preview-new-draft"] .user-bubble__text')
          ?.textContent,
        allDraftIdsDistinct: new Set([...document.querySelectorAll('.composer-draft-queue__item')]
          .map(item => item.dataset.draftId)).size
          === document.querySelectorAll('.composer-draft-queue__item').length,
      }
    })()`)
    assert.equal(result.inFlight.status, "submitting", JSON.stringify(result))
    assert.equal(result.inFlight.label, "Đang gửi vào phiên")
    assert.equal(result.inFlight.disabled, true)
    assert.equal(result.inFlight.noEarlyBubble, true)
    assert.equal(result.duplicate.error, null)
    assert.equal(result.duplicate.value.accepted, true)
    assert.match(result.receiptVisible.text, /Đã gửi vào phiên/)
    assert.equal(result.receiptVisible.actions, 0)
    assert.equal(result.confirmed.remaining, 11)
    assert.equal(result.confirmed.bubbles, 1)
    assert.equal(result.confirmed.bubbleText, result.original)
    assert.equal(result.confirmed.firstDraftGone, true)
    assert.equal(result.confirmed.unrelatedDraftStillQueued, true)
    assert.equal(result.removed.bubbleNotCreated, true)
    assert.equal(result.removed.remaining, 10)
    assert.equal(result.added.error, null)
    assert.equal(result.newBubbleText, "Tin nhắn nhập mới chờ xác nhận")
    assert.equal(result.allDraftIdsDistinct, true)
    console.log("PASS preview tick: submitting -> one transcript bubble; X only removes")
  } finally {
    win.destroy()
  }
}

run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
