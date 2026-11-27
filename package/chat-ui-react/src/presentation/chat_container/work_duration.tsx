import { useEffect, useRef, useState } from "react"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
const alarmIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0Ij48ZyBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBzdHJva2Utd2lkdGg9IjIiPjxjaXJjbGUgY3g9IjEyIiBjeT0iMTMiIHI9IjkiLz48cGF0aCBkPSJNMTUuNSA5LjVMMTIgMTNtNyA2bDEgM001IDE5bC0xIDNNMiA1bDMtM20xNCAwbDMgM00xMiA0VjIiLz48L2c+PC9zdmc+"
const copyIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0Ij48cGF0aCBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBzdHJva2Utd2lkdGg9IjIiIGQ9Ik05IDlWNi4yYzAtMS4xMiAwLTEuNjguMjE4LTIuMTA4Yy4xOTItLjM3Ny40OTctLjY4Mi44NzQtLjg3NEMxMC41MiAzIDExLjA4IDMgMTIuMiAzaDUuNmMxLjEyIDAgMS42OCAwIDIuMTA4LjIxOGEyIDIgMCAwIDEgLjg3NC44NzRDMjEgNC41MiAyMSA1LjA4IDIxIDYuMnY1LjZjMCAxLjEyIDAgMS42OC0uMjE4IDIuMTA4YTIgMiAwIDAgMS0uODc0Ljg3NEMxOS40OCAxNSAxOC45MiAxNSAxNy44MDMgMTVIMTVNOSA5SDYuMmMtMS4xMiAwLTEuNjggMC0yLjEwOC4yMThhMiAyIDAgMCAwLS44NzQuODc0QzMgMTAuNTIgMyAxMS4wOCAzIDEyLjJ2NS42YzAgMS4xMiAwIDEuNjguMjE4IDIuMTA4YTIgMiAwIDAgMCAuODc0Ljg3NGMuNDI3LjIxOC45ODcuMjE4IDIuMTA1LjIxOGg1LjYwN2MxLjExNyAwIDEuNjc2IDAgMi4xMDQtLjIxOGEyIDIgMCAwIDAgLjg3NC0uODc0Yy4yMTgtLjQyOC4yMTgtLjk4Ny4yMTgtMi4xMDVWMTVNOSA5aDIuOGMxLjEyIDAgMS42OCAwIDIuMTA4LjIxOGEyIDIgMCAwIDEgLjg3NC44NzRjLjIxOC40MjcuMjE4Ljk4Ny4yMTggMi4xMDVWMTUiLz48L3N2Zz4="
const copyProgressIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0Ij48Zz48Y2lyY2xlIGN4PSIxMiIgY3k9IjMiIHI9IjEiIGZpbGw9ImN1cnJlbnRDb2xvciI+PGFuaW1hdGUgaWQ9IlNWR2VsZ29xaHVBIiBhdHRyaWJ1dGVOYW1lPSJyIiBiZWdpbj0iMDtTVkdTUnpKeWJTSi5lbmQtMC41cyIgY2FsY01vZGU9InNwbGluZSIgZHVyPSIwLjZzIiBrZXlTcGxpbmVzPSIuMjcsLjQyLC4zNywuOTk7LjUzLDAsLjYxLC43MyIgdmFsdWVzPSIxOzI7MSIvPjwvY2lyY2xlPjxjaXJjbGUgY3g9IjE2LjUiIGN5PSI0LjIxIiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdCY1F1NmNDaSIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR2VsZ29xaHVBLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48Y2lyY2xlIGN4PSI3LjUiIGN5PSI0LjIxIiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdTUnpKeWJTSiIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR2VaR3pOZFZaLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48Y2lyY2xlIGN4PSIxOS43OSIgY3k9IjcuNSIgcj0iMSIgZmlsbD0iY3VycmVudENvbG9yIj48YW5pbWF0ZSBpZD0iU1ZHRzVRMGZlME0iIGF0dHJpYnV0ZU5hbWU9InIiIGJlZ2luPSJTVkdCY1F1NmNDaS5iZWdpbiswLjFzIiBjYWxjTW9kZT0ic3BsaW5lIiBkdXI9IjAuNnMiIGtleVNwbGluZXM9Ii4yNywuNDIsLjM3LC45OTsuNTMsMCwuNjEsLjczIiB2YWx1ZXM9IjE7MjsxIi8+PC9jaXJjbGU+PGNpcmNsZSBjeD0iNC4yMSIgY3k9IjcuNSIgcj0iMSIgZmlsbD0iY3VycmVudENvbG9yIj48YW5pbWF0ZSBpZD0iU1ZHZVpHek5kVloiIGF0dHJpYnV0ZU5hbWU9InIiIGJlZ2luPSJTVkdVVG5paGNhbC5iZWdpbiswLjFzIiBjYWxjTW9kZT0ic3BsaW5lIiBkdXI9IjAuNnMiIGtleVNwbGluZXM9Ii4yNywuNDIsLjM3LC45OTsuNTMsMCwuNjEsLjczIiB2YWx1ZXM9IjE7MjsxIi8+PC9jaXJjbGU+PGNpcmNsZSBjeD0iMjEiIGN5PSIxMiIgcj0iMSIgZmlsbD0iY3VycmVudENvbG9yIj48YW5pbWF0ZSBpZD0iU1ZHOGFRRzhkcGMiIGF0dHJpYnV0ZU5hbWU9InIiIGJlZ2luPSJTVkdHNVEwZmUwTS5iZWdpbiswLjFzIiBjYWxjTW9kZT0ic3BsaW5lIiBkdXI9IjAuNnMiIGtleVNwbGluZXM9Ii4yNywuNDIsLjM3LC45OTsuNTMsMCwuNjEsLjczIiB2YWx1ZXM9IjE7MjsxIi8+PC9jaXJjbGU+PGNpcmNsZSBjeD0iMyIgY3k9IjEyIiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdVVG5paGNhbCIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR0hrdHN2VDVRLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48Y2lyY2xlIGN4PSIxOS43OSIgY3k9IjE2LjUiIHI9IjEiIGZpbGw9ImN1cnJlbnRDb2xvciI+PGFuaW1hdGUgaWQ9IlNWR3FDRjNTY3JkIiBhdHRyaWJ1dGVOYW1lPSJyIiBiZWdpbj0iU1ZHOGFRRzhkcGMuYmVnaW4rMC4xcyIgY2FsY01vZGU9InNwbGluZSIgZHVyPSIwLjZzIiBrZXlTcGxpbmVzPSIuMjcsLjQyLC4zNywuOTk7LjUzLDAsLjYxLC43MyIgdmFsdWVzPSIxOzI7MSIvPjwvY2lyY2xlPjxjaXJjbGUgY3g9IjQuMjEiIGN5PSIxNi41IiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdIa3RzdlQ1USIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR1NGTkNCYnhiLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48Y2lyY2xlIGN4PSIxNi41IiBjeT0iMTkuNzkiIHI9IjEiIGZpbGw9ImN1cnJlbnRDb2xvciI+PGFuaW1hdGUgaWQ9IlNWR01GWW8xY0pOIiBhdHRyaWJ1dGVOYW1lPSJyIiBiZWdpbj0iU1ZHcUNGM1NjcmQuYmVnaW4rMC4xcyIgY2FsY01vZGU9InNwbGluZSIgZHVyPSIwLjZzIiBrZXlTcGxpbmVzPSIuMjcsLjQyLC4zNywuOTk7LjUzLDAsLjYxLC43MyIgdmFsdWVzPSIxOzI7MSIvPjwvY2lyY2xlPjxjaXJjbGUgY3g9IjcuNSIgY3k9IjE5Ljc5IiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdTRk5DQmJ4YiIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR0xTb0xwZE9JLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48Y2lyY2xlIGN4PSIxMiIgY3k9IjIxIiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiPjxhbmltYXRlIGlkPSJTVkdMU29McGRPSSIgYXR0cmlidXRlTmFtZT0iciIgYmVnaW49IlNWR01GWW8xY0pOLmJlZ2luKzAuMXMiIGNhbGNNb2RlPSJzcGxpbmUiIGR1cj0iMC42cyIga2V5U3BsaW5lcz0iLjI3LC40MiwuMzcsLjk5Oy41MywwLC42MSwuNzMiIHZhbHVlcz0iMTsyOzEiLz48L2NpcmNsZT48YW5pbWF0ZVRyYW5zZm9ybSBhdHRyaWJ1dGVOYW1lPSJ0cmFuc2Zvcm0iIGR1cj0iNnMiIHJlcGVhdENvdW50PSJpbmRlZmluaXRlIiB0eXBlPSJyb3RhdGUiIHZhbHVlcz0iMzYwIDEyIDEyOzAgMTIgMTIiLz48L2c+PC9zdmc+"
const likeFilledIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNCIgaGVpZ2h0PSIxNCIgdmlld0JveD0iMCAwIDE0IDE0Ij48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLjYgMC43KSBzY2FsZSgwLjkpIj48cGF0aCBmaWxsPSJjdXJyZW50Q29sb3IiIGZpbGwtcnVsZT0iZXZlbm9kZCIgY2xpcC1ydWxlPSJldmVub2RkIiBkPSJNNy42OC43NzhjLjkxMyAwIDEuNjE2LjgwOCAxLjQ5IDEuNzEybC0uMTk3IDEuNGgxLjkxNWMuNTY3IDAgMS4zMjcuMjY4IDEuOTQ0Ljc2MkMxMy40NjYgNS4xNTggMTQgNS45NDQgMTQgN2MwIC45ODYtLjQ3NyAyLjUwMS0xLjE2OSAzLjc1NWMtLjM1LjYzMy0uNzcgMS4yMzMtMS4yNDUgMS42OGMtLjQ2OS40NDMtMS4wNDMuNzg2LTEuNjg3Ljc4NmMtMi40MyAwLTQuNTE0LS41Ni01LjU3My0uODZhLjMuMyAwIDAgMC0uMDctLjAxYS4yNTcuMjU3IDAgMCAxLS4yNTYtLjI1N1Y1LjIyYTEgMSAwIDAgMSAuMTgyLS41NzVsMi4yNjctMy4yMjdjLjI4Mi0uNDAxLjc0MS0uNjQgMS4yMy0uNjRtLTYuMzA1IDMuNzVDLjYxNSA0LjUyOCAwIDUuMTQ0IDAgNS45MDN2NS43NWExLjM3NSAxLjM3NSAwIDEgMCAyLjc1IDB2LTUuNzVjMC0uNzYtLjYxNi0xLjM3NS0xLjM3NS0xLjM3NSIgLz48L2c+PC9zdmc+"
const likeOutlineIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNCIgaGVpZ2h0PSIxNCIgdmlld0JveD0iMCAwIDE0IDE0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPgogIDxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDAuNiAwLjcpIHNjYWxlKDAuOSkiPgogICAgPHBhdGggZD0iTTcuNjguNzc4Yy45MTMgMCAxLjYxNi44MDggMS40OSAxLjcxMmwtLjE5NyAxLjRoMS45MTVjLjU2NyAwIDEuMzI3LjI2OCAxLjk0NC43NjJDMTMuNDY2IDUuMTU4IDE0IDUuOTQ0IDE0IDdjMCAuOTg2LS40NzcgMi41MDEtMS4xNjkgMy43NTVjLS4zNS42MzMtLjc3IDEuMjMzLTEuMjQ1IDEuNjhjLS40NjkuNDQzLTEuMDQzLjc4Ni0xLjY4Ny43ODZjLTIuNDMgMC00LjUxNC0uNTYtNS41NzMtLjg2YS4zLjMgMCAwIDAtLjA3LS4wMWEuMjU3LjI1NyAwIDAgMS0uMjU2LS4yNTdWNS4yMmExIDEgMCAwIDEgLjE4Mi0uNTc1bDIuMjY3LTMuMjI3Yy4yODItLjQwMS43NDEtLjY0IDEuMjMtLjY0bS02LjMwNSAzLjc1Qy42MTUgNC41MjggMCA1LjE0NCAwIDUuOTAzdjUuNzVhMS4zNzUgMS4zNzUgMCAxIDAgMi43NSAwdi01Ljc1YzAtLjc2LS42MTYtMS4zNzUtMS4zNzUtMS4zNzUiLz4KICA8L2c+Cjwvc3ZnPgo="
const dislikeFilledIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNCIgaGVpZ2h0PSIxNCIgdmlld0JveD0iMCAwIDE0IDE0Ij48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNCAxNCkgc2NhbGUoLTEgLTEpIj48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgwLjYgMC43KSBzY2FsZSgwLjkpIj48cGF0aCBmaWxsPSJjdXJyZW50Q29sb3IiIGZpbGwtcnVsZT0iZXZlbm9kZCIgY2xpcC1ydWxlPSJldmVub2RkIiBkPSJNNy42OC43NzhjLjkxMyAwIDEuNjE2LjgwOCAxLjQ5IDEuNzEybC0uMTk3IDEuNGgxLjkxNWMuNTY3IDAgMS4zMjcuMjY4IDEuOTQ0Ljc2MkMxMy40NjYgNS4xNTggMTQgNS45NDQgMTQgN2MwIC45ODYtLjQ3NyAyLjUwMS0xLjE2OSAzLjc1NWMtLjM1LjYzMy0uNzcgMS4yMzMtMS4yNDUgMS42OGMtLjQ2OS40NDMtMS4wNDMuNzg2LTEuNjg3Ljc4NmMtMi40MyAwLTQuNTE0LS41Ni01LjU3My0uODZhLjMuMyAwIDAgMC0uMDctLjAxYS4yNTcuMjU3IDAgMCAxLS4yNTYtLjI1N1Y1LjIyYTEgMSAwIDAgMSAuMTgyLS41NzVsMi4yNjctMy4yMjdjLjI4Mi0uNDAxLjc0MS0uNjQgMS4yMy0uNjRtLTYuMzA1IDMuNzVDLjYxNSA0LjUyOCAwIDUuMTQ0IDAgNS45MDN2NS43NWExLjM3NSAxLjM3NSAwIDEgMCAyLjc1IDB2LTUuNzVjMC0uNzYtLjYxNi0xLjM3NS0xLjM3NS0xLjM3NSIgLz48L2c+PC9nPjwvc3ZnPg=="
const dislikeOutlineIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNCIgaGVpZ2h0PSIxNCIgdmlld0JveD0iMCAwIDE0IDE0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPgogIDxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE0IDE0KSBzY2FsZSgtMSAtMSkiPgogICAgPGcgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMC42IDAuNykgc2NhbGUoMC45KSI+CiAgICAgIDxwYXRoIGQ9Ik03LjY4Ljc3OGMuOTEzIDAgMS42MTYuODA4IDEuNDkgMS43MTJsLS4xOTcgMS40aDEuOTE1Yy41NjcgMCAxLjMyNy4yNjggMS45NDQuNzYyQzEzLjQ2NiA1LjE1OCAxNCA1Ljk0NCAxNCA3YzAgLjk4Ni0uNDc3IDIuNTAxLTEuMTY5IDMuNzU1Yy0uMzUuNjMzLS43NyAxLjIzMy0xLjI0NSAxLjY4Yy0uNDY5LjQ0My0xLjA0My43ODYtMS42ODcuNzg2Yy0yLjQzIDAtNC41MTQtLjU2LTUuNTczLS44NmEuMy4zIDAgMCAwLS4wNy0uMDFhLjI1Ny4yNTcgMCAwIDEtLjI1Ni0uMjU3VjUuMjJhMSAxIDAgMCAxIC4xODItLjU3NWwyLjI2Ny0zLjIyN2MuMjgyLS40MDEuNzQxLS42NCAxLjIzLS42NG0tNi4zMDUgMy43NUMuNjE1IDQuNTI4IDAgNS4xNDQgMCA1LjkwM3Y1Ljc1YTEuMzc1IDEuMzc1IDAgMSAwIDIuNzUgMHYtNS43NWMwLS43Ni0uNjE2LTEuMzc1LTEuMzc1LTEuMzc1Ii8+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4K"

/** Production duration presentation. Both live and completed clocks start
 * when the user sends the message. A completed clock ends at native EOF;
 * its controls are unlocked separately by the durable SQLite seal. */
export function formatWorkDuration(totalSeconds: number): string {
  if (!Number.isSafeInteger(totalSeconds) || totalSeconds < 0)
    throw Error("Invalid Session duration")
  const d = Math.floor(totalSeconds / 86400)
  const h = Math.floor(totalSeconds % 86400 / 3600)
  const p = Math.floor(totalSeconds % 3600 / 60)
  const s = totalSeconds % 60
  if (d > 0) return `${d}d ${h}h ${p}p ${s}s`
  if (h > 0) return `${h}h ${p}p ${s}s`
  if (p > 0) return `${p}p ${s}s`
  return `${s}s`
}

// The supplied BouncingBall.svg is kept as a standalone image document. Its
// original SMIL IDs/begin-end chains are never rewritten with React useId().
// A data URL also survives both package-based and bundled Electron consumers.
const bouncingBallSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" color="#b8b8b8"><ellipse cx="12" cy="5" fill="currentColor" rx="4" ry="4"><animate id="SVG2g6X4cnm" fill="freeze" attributeName="cy" begin="0;SVGYUW1Wdmy.end" calcMode="spline" dur="0.375s" keySplines=".33,0,.66,.33" values="5;20"/><animate attributeName="rx" begin="SVG2g6X4cnm.end" calcMode="spline" dur="0.05s" keySplines=".33,0,.66,.33;.33,.66,.66,1" values="4;4.8;4"/><animate attributeName="ry" begin="SVG2g6X4cnm.end" calcMode="spline" dur="0.05s" keySplines=".33,0,.66,.33;.33,.66,.66,1" values="4;3;4"/><animate id="SVGb9s1Jd3o" attributeName="cy" begin="SVG2g6X4cnm.end" calcMode="spline" dur="0.025s" keySplines=".33,0,.66,.33" values="20;20.5"/><animate id="SVGYUW1Wdmy" attributeName="cy" begin="SVGb9s1Jd3o.end" calcMode="spline" dur="0.4s" keySplines=".33,.66,.66,1" values="20.5;5"/></ellipse></svg>'
const bouncingBallSrc = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(bouncingBallSvg)}`

export type SessionRating = "like" | "dislike" | null

/** A finished Send runs from the user's Send timestamp through native EOF.
 * The old first-AI timestamp is NOT a valid start for a single-row reply:
 * when the only AI row arrives at EOF it would report "0s" incorrectly.
 * Legacy history can recover the start from its persisted user-message row. */
export function resolveFinishedSendStart(
  duration: { firstAiRowAtMs: number; sessionEndedAtMs: number; sendStartedAtMs?: number },
  userMessageAtMs?: number,
): number {
  const eligible = (at: number | undefined) => typeof at === "number"
    && Number.isSafeInteger(at) && at >= 0 && at <= duration.sessionEndedAtMs
  const sources = [duration.sendStartedAtMs, userMessageAtMs].filter(eligible) as number[]
  return sources.length ? Math.min(...sources) : duration.firstAiRowAtMs
}

export function WorkDurationRow({ startAtMs, endedAtMs, finalizing, finalized, sendId, rating,
  onCopySession, onRateSession, onActionError }: {
  startAtMs?: number
  endedAtMs?: number
  finalizing?: boolean
  finalized?: boolean
  sendId?: string
  rating?: SessionRating
  onCopySession?: (sendId: string) => Promise<void>
  onRateSession?: (sendId: string, rating: SessionRating) => Promise<void>
  onActionError?: (cause: unknown) => void
}) {
  const { t } = useLocale()
  const [now, setNow] = useState(Date.now)
  const ended = endedAtMs !== undefined
  const settling = ended || finalizing === true
  // Native EOF and history projection are NOT a committed database boundary.
  // Feedback and whole-session copying unlock only after the backend proves
  // that the final AI row and the durable Session seal have been persisted.
  const sealed = ended && finalized === true
  const [selected, setSelected] = useState<SessionRating>(rating ?? null)
  // Keep async operation guards outside React rendering. Toggling a shared
  // `pending` state used to disable/repaint *all* three icons and applied a
  // progress cursor even to untouched buttons. Existing bubble Copy does not
  // do that, and neither should this row.
  const copying = useRef(false)
  const [copyingActive, setCopyingActive] = useState(false)
  const ratingInFlight = useRef(false)
  const [ratingPending, setRatingPending] = useState<"like" | "dislike" | null>(null)
  const persistedRating = useRef<SessionRating>(rating ?? null)
  const desiredRating = useRef<SessionRating>(rating ?? null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const restored = rating ?? null
    // Pending votes stay in the spinner state until SQLite acknowledges them.
    // Repainting a history page must not overwrite the in-flight request.
    if (!ratingInFlight.current) {
      persistedRating.current = restored
      desiredRating.current = restored
      setSelected(restored)
    }
  }, [rating, sendId])
  useEffect(() => {
    if (!copied) return
    const timeout = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timeout)
  }, [copied])
  useEffect(() => {
    if (!sealed) setCopied(false)
  }, [sealed])
  useEffect(() => {
    if (settling || startAtMs === undefined) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [settling, startAtMs])
  const lastElapsed = useRef<{ sendId?: string; seconds: number } | null>(null)
  const end = ended ? endedAtMs : !settling && startAtMs !== undefined ? Math.max(now, startAtMs) : undefined
  const exactSeconds = typeof startAtMs === "number" && Number.isSafeInteger(startAtMs) && startAtMs >= 0
    && typeof end === "number" && Number.isSafeInteger(end) && end >= startAtMs
    ? Math.floor((end - startAtMs) / 1000) : undefined
  const seconds = exactSeconds ?? (settling && !ended && lastElapsed.current?.sendId === sendId
    ? lastElapsed.current?.seconds : undefined)
  useEffect(() => {
    if (!settling && exactSeconds !== undefined) lastElapsed.current = { sendId, seconds: exactSeconds }
  }, [settling, sendId, exactSeconds])
  if (seconds === undefined && (!settling || sealed)) return null
  const duration = seconds === undefined ? undefined : formatWorkDuration(seconds)
  const copySession = async () => {
    if (!sealed || !sendId || !onCopySession || copying.current) return
    copying.current = true
    setCopyingActive(true)
    setCopied(false)
    try {
      await onCopySession(sendId)
      setCopied(true)
    } catch (cause) { onActionError?.(cause) }
    finally {
      copying.current = false
      setCopyingActive(false)
    }
  }
  const persistRating = async () => {
    if (!sendId || !onRateSession || ratingInFlight.current) return
    ratingInFlight.current = true
    try {
      // A click instantly shows the exact supplied 12DotsScaleRotate.svg;
      // only an acknowledged DB write changes the filled/outlined selection.
      // Rapid presses coalesce and serialize so stale acknowledgements cannot
      // overwrite a newer Like/Dislike decision.
      while (persistedRating.current !== desiredRating.current) {
        const requested = desiredRating.current
        try {
          await onRateSession(sendId, requested)
          persistedRating.current = requested
        } catch (cause) {
          desiredRating.current = persistedRating.current
          onActionError?.(cause)
          return
        }
      }
      setSelected(persistedRating.current)
    } finally {
      ratingInFlight.current = false
      setRatingPending(null)
    }
  }
  const rateSession = (rating: "like" | "dislike") => {
    if (!sealed || !sendId || !onRateSession) return
    const next = desiredRating.current === rating ? null : rating
    desiredRating.current = next
    setRatingPending(rating)
    void persistRating()
  }
  return <div className="chat-work-duration"
    data-duration-mode={sealed ? "finalized" : settling ? "finalizing" : "approximate"} data-send-id={sendId}>
    <div className="chat-work-duration__caption" role="status" aria-live="off">
      <span className="chat-work-duration__timing">
        {sealed
          ? <img className="chat-work-duration__icon" src={alarmIcon} alt="" aria-hidden="true"/>
          : !settling && <img className="chat-work-duration__icon" src={bouncingBallSrc} alt="" aria-hidden="true"/>}
        <span>{sealed ? duration : settling ? (duration === undefined ? "Đang chốt phiên" : `Đang chốt phiên · ${duration}`)
          : t("chat.workDuration.running", { duration: duration! })}</span>
      </span>
      {sealed && sendId && <span className="chat-work-duration__actions" role="group" aria-label="Thao tác với phiên đã lưu">
        {onCopySession && <button className="chat-work-duration__action" type="button"
          title={copyingActive ? "Đang sao chép toàn bộ phiên" :
            copied ? "Đã sao chép toàn bộ phiên" : "Sao chép toàn bộ phiên từ DB"}
          aria-label={copyingActive ? "Đang sao chép phiên" :
            copied ? "Đã sao chép phiên" : "Sao chép phiên"}
          onClick={() => void copySession()}>
          <img src={copyingActive ? copyProgressIcon : copyIcon} alt="" aria-hidden="true"/>
          {copied && <span className="chat-work-duration__copied">Đã sao chép</span>}
        </button>}
        {onRateSession && <>
          <button className="chat-work-duration__action" type="button" title="Thích phiên này"
            aria-label={ratingPending === "like" ? "Đang lưu đánh giá thích" : "Thích phiên này"}
            aria-pressed={selected === "like"}
            onClick={() => rateSession("like")}>
            <img src={ratingPending === "like" ? copyProgressIcon
              : selected === "like" ? likeFilledIcon : likeOutlineIcon} alt="" aria-hidden="true"/>
          </button>
          <button className="chat-work-duration__action" type="button" title="Không thích phiên này"
            aria-label={ratingPending === "dislike" ? "Đang lưu đánh giá không thích" : "Không thích phiên này"}
            aria-pressed={selected === "dislike"}
            onClick={() => rateSession("dislike")}>
            <img src={ratingPending === "dislike" ? copyProgressIcon
              : selected === "dislike" ? dislikeFilledIcon : dislikeOutlineIcon} alt="" aria-hidden="true"/>
          </button>
        </>}
      </span>}
    </div>
  </div>
}
