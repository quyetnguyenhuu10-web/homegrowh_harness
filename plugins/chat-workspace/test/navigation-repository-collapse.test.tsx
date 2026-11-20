import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationNavigation } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"

const root = resolve(import.meta.dir, "../../..")

test("every repository starts expanded with an accessible chevron beside its name", () => {
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [
      { kind: "repository", path: "D:/repo-a", name: "Repo A", conversations: [
        { kind: "conversation", id: "a", title: "Chat A" },
      ] },
      { kind: "repository", path: "D:/repo-b", name: "Repo B", conversations: [
        { kind: "conversation", id: "b", title: "Chat B" },
      ] },
    ],
    state: createConversationNavigationState("a", "D:/repo-a"),
    requestBuffer: { push() {} },
  }))
  expect(html).toContain('aria-label="Thu gọn hội thoại: Repo A" aria-expanded="true" aria-controls="left-panel-repo-conversations-0"')
  expect(html).toContain('aria-label="Thu gọn hội thoại: Repo B" aria-expanded="true" aria-controls="left-panel-repo-conversations-1"')
  expect(html).toContain('id="left-panel-repo-conversations-0" class="left-panel__project-conversations"')
  expect(html).toContain('id="left-panel-repo-conversations-1" class="left-panel__project-conversations"')
  expect(html).toMatch(/Repo A<\/span><svg class="left-panel__project-chevron"/)
  expect(html).toContain("Chat A")
  expect(html).toContain("Chat B")
  expect((html.match(/left-panel__project-new-chat/g) ?? [])).toHaveLength(2)
})

test("repo fold state is per-path and hides its conversation panel independently of Show more", () => {
  const source = readFileSync(resolve(root,
    "package/chat-ui-react/src/presentation/navigation/navigation.public.tsx"), "utf8")
  const css = readFileSync(resolve(root,
    "package/chat-ui-react/src/presentation/navigation/LeftPanel.css"), "utf8")
  expect(source).toContain('const [collapsedRepositories, setCollapsedRepositories]')
  expect(source).toContain('collapsedRepositories.has(key(repository.path))')
  expect(source).toContain('onClick={() => toggleRepository(repository.path)}')
  expect(source).toContain('hidden={collapsed}')
  expect(source).toContain('aria-expanded={!collapsed}')
  expect(source).toContain('onClick={() => create(repository.path)}')
  expect(source).toContain('const showAll = expanded.has(key(repository.path))')
  expect(css).toMatch(/\.left-panel__project-conversations\[hidden\]\s*\{\s*display: none;/)
  expect(css).toContain('.left-panel__project-chevron.is-collapsed')
})

test("collapsed repository titles are quieter than expanded titles, including the active repository", () => {
  const html = renderToStaticMarkup(createElement(ConversationNavigation, {
    items: [{ kind: "repository", path: "D:/repo-a", name: "Repo A",
      conversations: [{ kind: "conversation", id: "a", title: "Chat A" }] }],
    state: createConversationNavigationState("a", "D:/repo-a"),
    requestBuffer: { push() {} },
    initiallyCollapsedRepositories: ["D:/repo-a"],
  }))
  const styles = readFileSync(resolve(root,
    "package/chat-ui-react/src/presentation/navigation/styles.css"), "utf8")
  expect(html).toContain('aria-label="Mở rộng hội thoại: Repo A" aria-expanded="false"')
  expect(html).toContain('class="left-panel__project-group is-active"')
  expect(styles).toMatch(/\.hh-ui \.left-panel__project-group\.is-active \.left-panel__project-name\s*\{[^}]*color: #c1c1c1;/)
  expect(styles).toMatch(/\.hh-ui \.left-panel__project-group\.is-active \.left-panel__project-toggle\[aria-expanded="false"\] \.left-panel__project-name\s*\{[^}]*color: #858585;/)
  const collapsedIcon = '.hh-ui .left-panel__project-group:not(.is-provisioning-failed) .left-panel__project-toggle[aria-expanded="false"] .iicon-left-panel-project-folder'
  const collapsedTitle = '.hh-ui .left-panel__project-toggle[aria-expanded="false"] .left-panel__project-name'
  expect(styles).toContain(`${collapsedIcon},\n${collapsedTitle},`)
  // Both folder icon and title take their color directly from authored CSS.
  expect(styles).toMatch(/\.hh-ui \.left-panel__project-group\.is-active \.left-panel__project-toggle\[aria-expanded="false"\] \.left-panel__project-name\s*\{[^}]*color: #696969;/)
})
