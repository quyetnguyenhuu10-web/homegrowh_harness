import { expect, test } from "bun:test"
import { revealSelectedConversation } from "../../../package/chat-workspace/src/presentation/navigation/visibility.js"

function fixture({ listTop = 40, rowOffset = 600, listScroll = 0, navHeight = 300,
  listHeight = 160 }: { listTop?: number; rowOffset?: number; listScroll?: number;
    navHeight?: number; listHeight?: number } = {}) {
  const nav = { scrollTop: 0, clientTop: 0, clientHeight: navHeight, scrollHeight: 1500,
    getBoundingClientRect: () => ({ top: 0 }) }
  const list = { scrollTop: listScroll, clientTop: 0, clientHeight: listHeight, scrollHeight: 960,
    getBoundingClientRect: () => ({ top: listTop - nav.scrollTop }) }
  const row = {
    closest: (selector: string) => selector === ".left-panel__nav" ? nav : list,
    getBoundingClientRect: () => {
      const top = listTop - nav.scrollTop + rowOffset - list.scrollTop
      return { top, bottom: top + 32 }
    },
  }
  return { nav, list, row, root: { querySelector: () => row } as unknown as ParentNode }
}

test("new selection below the repository preview is revealed without moving the outer nav", () => {
  const { root, list, nav, row } = fixture()
  revealSelectedConversation(root)
  expect(list.scrollTop).toBe(472)
  expect(nav.scrollTop).toBe(0)
  expect(row.getBoundingClientRect().bottom).toBe(200)
})

test("selection above the preview scrolls up and a visible selection preserves both scroll positions", () => {
  const above = fixture({ rowOffset: 100, listScroll: 500 })
  revealSelectedConversation(above.root)
  expect(above.list.scrollTop).toBe(100)
  const visible = fixture({ rowOffset: 500, listScroll: 400 })
  revealSelectedConversation(visible.root)
  expect(visible.list.scrollTop).toBe(400)
  expect(visible.nav.scrollTop).toBe(0)
})

test("selection in a repository below the fold reveals the inner list before the outer nav", () => {
  const { root, list, nav, row } = fixture({ listTop: 500, navHeight: 200 })
  revealSelectedConversation(root)
  expect(list.scrollTop).toBe(472)
  expect(nav.scrollTop).toBe(460)
  expect(row.getBoundingClientRect().bottom).toBe(200)
})

test("expanded repository leaves its list alone and reveals selection through the outer nav", () => {
  const { root, list, nav } = fixture({ listHeight: 960, navHeight: 200 })
  revealSelectedConversation(root)
  expect(list.scrollTop).toBe(0)
  expect(nav.scrollTop).toBe(472)
})

test("missing selection waits for the catalog without touching another conversation", () => {
  expect(() => revealSelectedConversation({ querySelector: () => null } as unknown as ParentNode)).not.toThrow()
})
