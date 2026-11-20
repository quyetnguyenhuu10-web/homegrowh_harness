# Six Tool Group UI directions

Isolated, browser-only visual exploration for Homegrowh Harness. It does not load a production session, modify the Host/Chat Workspace or execute any tool. Six UI treatments render the **same** simulated eight-call trace and share one playback controller.

## Run

```powershell
cd D:\homegrowh_harness\demos\tool-groups-six
node server.mjs
# Open http://127.0.0.1:8796/
```

## Skill-driven directions

The repo's actual `skill/taste-skill/skills/taste-skill/SKILL.md` app-screen workflow and six generated style directions in `.taste-skill/*/direction.json` informed six distinct layouts:

1. **Stack / Accordion** — `framed-sheet`: compact, disclosure-first tool rows.
2. **Timeline** — `accent-ladder`: read execution chronologically.
3. **Board** — `achromatic-ledger`: organize by queued/running/finished state.
4. **Console** — `data-terminal`: dense raw stream for power users.
5. **Tree** — `true-black-flat`: nested, IDE-like navigation.
6. **Inspector** — `editorial-greeting`: index and detail side by side.

Also used `skill/ui-sources/frontend-design/SKILL.md`, `skill/codex-panel-ui/SKILL.md`, and `skill/ui-sources/web-design-guidelines/SKILL.md` for hierarchy, accessibility, focus behavior and Desktop context. Styles were adapted for a 3-up comparison with the same sample trace rather than six unrelated app screens.

All displayed activity (including errors and outputs) is **mock data**. Buttons change only local browser state. The storyboard contains one intentional failed typecheck, then a correction and successful verification, to demonstrate errors as well as completion.
