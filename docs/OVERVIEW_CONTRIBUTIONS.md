# Host Overview contributions

The Host owns one Overview popup, its button, open/close state and catalog routing.
The workspace grants a `data-host-overview-anchor` slot immediately before its
Right Panel button and attaches it using `desktopNative.mountOverviewAction(id)`;
the returned disposer only releases that presentation anchor.

## extension.toml v1 (shipped or published)

An optional `overview` table opts a right.panel extension in. All fields are
required; undeclared keys, unsupported summary/actions, cross-extension targets,
non-panel contributions and invalid icons are rejected by the existing catalog
parser (the authoritative TOML schema).

```toml
overview = { enabled = true, label = "Changes", icon = "git", summary = "diff", action = "open-extension", target = "github" }
```

- Absence means no Overview contribution. `enabled` must be `true` when present.
- `label`: non-empty display label, at most 100 characters.
- `icon`: existing Host icon identifier (`[a-z][a-z0-9-]*`).
- `summary`: `diff` or `text`.
- `action`: `open-extension`.
- `target`: the declaring extension ID, with `view = "right.panel"`.

## Summary contract

`EmbeddedViewContext.publishOverview?(OverviewSummary)` is supplied only to the
Host-authorized mount for a declared contribution. No second registration or
lifecycle policy exists. The **existing view owner** keeps its latest presentation
summary on the same mounted/retained view record; the existing disposer invalidates
the callback. Late publication after disposal cannot restore stale data. Parking
retains the contribution; restoring never starts another instance. Catalog removal
hides the entry and the normal uninstall/reload path disposes the view.

`OverviewSummary` in `package/desktop_protocol` is a discriminated union:

- `ready`, `kind: diff`, non-negative safe-integer `additions` and `deletions`, optional `detail`.
- `ready`, `kind: text`, `text`.
- `loading | unavailable | error`, `message` (no fabricated numeric counts).

The ready kind must match TOML. Strings render as text, not HTML. Malformed summary
publication raises the existing six-field protocol error. Operational Git errors
remain in Git's original error banner; Overview shows a short availability message.

Activation calls the existing `openInstalled` operation. Before first activation,
installed entries show “Chưa sẵn sàng — nhấn để mở”; Overview does **not** secretly
start a backend, mount a second view, or change extension lifetime to obtain data.
Opening Git once starts its normal retained view; its summary then remains live
when that existing view is hidden/parked. Closing a retained pane is not disposal.

## Git ownership and async identity

GitPanel uses only its existing Active Repository Buffer subscription. No Host
Overview repository listener exists; the buffer implementation is unchanged.
Git clears its presentation summary synchronously when that subscription delivers
a new repository, increments its existing async generation, and uses the same
`set_repository`/`repository_status` operations and backend instance. A summary
callback captured for an earlier repository cannot publish into the current one.

GitHubChanges publishes the exact `GitChangeSet` already returned to the Git view
for scope/base/commit. No extra diff call, numstat calculation or watcher is added.
Selection invalidates the existing request ID synchronously, before React effects;
loading, errors, cached committed results, explicit refresh and filesystem refresh
all pass through the same display path. A non-Git status publishes unavailable
without `+0 -0`; a later valid buffer event restores the normal comparison.

Reference UI entries for features without an existing activation API (Review,
Files, Terminal, Background Tasks) are not fake buttons/counts. Existing extension
contributions and the real Extensions catalog are the available Overview actions.
