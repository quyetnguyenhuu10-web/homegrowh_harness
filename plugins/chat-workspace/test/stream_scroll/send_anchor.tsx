import { selectionCore, createChatRenderBuffer } from '../../../../package/chat-workspace/src/ui/presentation.public.js'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ChatContainer } from '../support/composed_chat_container.js'

/** Send must never acquire a bottom pin that the reader did not already have. */
export async function verifySendAnchor() {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;z-index:10000'
  document.body.append(host)
  const root = createRoot(host)
  const paint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  const history = Array.from({ length: 40 }, (_, i) => ({
    id: `send-history-${i}`, type: 'reply' as const,
    content: `History ${i}.\n\n` + 'A prior long reply. '.repeat(26),
  }))
  const buffer = createChatRenderBuffer(history)
  const sent: string[] = []
  const inputBuffer = { push(input: { type: string; text: string }) {
    sent.push(input.text)
    buffer.push({ id: `sent-${sent.length}`, type: 'user', content: input.text })
    buffer.push({ id: `sent-reply-${sent.length}`, type: 'reply',
      content: 'Assistant responds.\n\n' + 'New content. '.repeat(50) })
    return true
  } }
  try {
    flushSync(() => root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
      inputBuffer={inputBuffer} scrollMode="tui" transcriptLoading={false}/>))
    await paint()
    const node = host.querySelector<HTMLDivElement>('.chat-transcript')!
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea.chat-composer__input')!
    const send = async (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (!setter) throw Error('Missing native textarea setter')
      setter.call(textarea, value)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await paint()
      const button = host.querySelector<HTMLButtonElement>('.chat-composer__send')
      if (!button || button.disabled) throw Error('Composer Send did not become available')
      button.click()
      await paint()
      if (sent.at(-1) !== value) throw Error('Composer did not send input through its buffer')
    }
    if (node.scrollHeight - node.clientHeight < 1000) throw Error('History is not scrollable')

    // Reproduce a scrollbar drag whose final scroll notification arrives after
    // pointerup. No wheel intent is available to release a stale bottom flag.
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * 0.4)
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    const readingTop = node.scrollTop
    const readingRow = host.querySelector<HTMLElement>('[data-row-id="send-history-16"]')!
    const readingY = readingRow.getBoundingClientRect().top
    await send('Send while reading earlier messages')
    await paint()
    if (Math.abs(node.scrollTop - readingTop) > 2
      || Math.abs(readingRow.getBoundingClientRect().top - readingY) > 2)
      throw Error(`Send jumped from the reader's position: ${readingTop} -> ${node.scrollTop}`)
    buffer.push({ id: 'reply-stream-after-send', type: 'reply', content: 'New reply\n\n'.repeat(45) })
    await paint()
    if (Math.abs(node.scrollTop - readingTop) > 2)
      throw Error('Streaming after Send reacquired the bottom pin while reading')

    node.scrollTop = node.scrollHeight
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    await paint()
    await send('Send while already at bottom')
    if (node.scrollHeight - node.clientHeight - node.scrollTop > 2)
      throw Error('Send lost the bottom pin even though the reader was at bottom')
    return { sendAwayFromBottom: true, streamAwayFromBottom: true, sendAtBottom: true }
  } finally {
    root.unmount()
    host.remove()
  }
}
