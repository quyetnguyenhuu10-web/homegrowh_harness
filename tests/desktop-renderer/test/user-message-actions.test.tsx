import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { formatUserMessageTime } from "../../../package/chat-ui-react/src/presentation/chat_container/user_message_actions.js"

test("user action row shows precise local time and the terminal copy icon under a user bubble", () => {
  const ms = new Date(2026, 9, 29, 13, 24, 41).getTime()
  expect(formatUserMessageTime(ms)).toContain("29/10/2026")
  expect(formatUserMessageTime(ms)).toContain("13:24")
  expect(formatUserMessageTime()).toBeNull()
  const buffer = createChatRenderBuffer([{ id: "user-1", type: "user", content: "Nội dung", timestampMs: ms }])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  expect(html).toContain('class="user-message__footer"')
  expect(html).toContain('class="user-message__timestamp"')
  expect(html).toContain("29/10/2026")
  expect(html).toContain("13:24")
  expect(html).toContain('aria-label="Sao chép tin nhắn"')
  expect(html.indexOf('class="user-bubble"')).toBeLessThan(html.indexOf('class="user-message__footer"'))
})
