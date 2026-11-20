import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const source=file=>readFileSync(new URL('../src/presentation/'+file,import.meta.url),'utf8')
test('reference palette separates normal reading text, navigation and subdued tools',()=>{
 const base=source('chat_container/styles.css'),theme=source('chat_container/theme.css'),nav=source('navigation/styles.css'),tools=source('chat_container/tool_group_spacing.css')
 assert.match(base,/--hh-reading-text: #e2e2e2;/)
 assert.match(base,/--hh-reading-secondary: #c5c5c5;/)
 assert.match(base,/--hh-reading-weight: 500;/)
 assert.match(theme,/--md-text: var\(--hh-reading-text, #e2e2e2\)/)
 assert.match(nav,/color: var\(--hh-conversation-color, #dbdbdb\)/)
 assert.match(nav,/color: var\(--hh-repository-color, #c1c1c1\)/)
 assert.match(tools,/--tool-heading-color: #929292/)
 assert.match(tools,/\.tool-group__statistics\s*\{[^}]*color: #929292/)
})
test('chat and File Changes share regular weight and live AI font',()=>{
 const theme=source('chat_container/theme.css'),changes=source('chat_container/file_changes.css'),nav=source('navigation/styles.css')
 assert.match(theme,/\.user-bubble\s*\{[^}]*font: var\(--hh-chat-text-weight, 400\)/)
 assert.match(theme,/\.markdown\s*\{[^}]*font-weight: var\(--hh-chat-text-weight, 400\)/)
 assert.match(theme,/\[data-markdown-renderer="streamdown"\]\s*\{[^}]*font-weight: var\(--hh-chat-text-weight, 400\)/)
 assert.match(changes,/\.file-change-card\s*\{[^}]*font-family: var\(--chat-ai-font, var\(--hh-interface-font\)\);\s*font-weight: var\(--hh-chat-text-weight, 400\)/)
 assert.match(changes,/\.file-change-heading strong\s*\{[^}]*font-weight: inherit/)
 assert.match(changes,/\.file-change-card button\s*\{[^}]*font-family: var\(--chat-ai-font/)
 assert.doesNotMatch(changes,/--hh-reading-weight/)
 assert.match(nav,/\.left-panel__conversation-title-text,[\s\S]*?font-weight: var\(--hh-chat-text-weight, 400\)/)
 assert.match(theme,/\.markdown strong\s*\{[^}]*font-weight: 700/)
})
