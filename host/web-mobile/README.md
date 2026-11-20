# Harness Web Mobile — independent server

Web Mobile lives in `host/web-mobile`, with its **own** Node backend in
`package/chat-workspace-mobile`. It is **not** a frontend of Web PC and does
not forward requests to port 28998. There is no session synchronization or
conversation mirroring between the two processes.

The mobile UI uses the original Chat UI and Chat Client SDKs: one shared
ChatContainer for Harness, Codex and Antigravity conversations; dismissible
ConversationNavigation; full composer, history paging, SSE, images and
approvals. No Home rail, Right Panel, splitter or vendor chat panel. New chat
opens a Harness/Codex/Antigravity selection popup.

## Build and start

Run from the repo root:

```powershell
cd D:\homegrowh_harness
npm --prefix host/web-mobile start -- --workspace D:\homegrowh_harness --db-root D:\hhdatabase1 --port 28999 --lan-ip 192.168.1.204
```

`prestart` builds the mobile frontend and the independent mobile Node
backend. Replace `192.168.1.204` if the PC Wi-Fi address has changed.
The launcher prints `workspace_ready` with two **distinct tokenized URLs**:

- `url` — `http://127.0.0.1:28999/<token>/index.html`, Mobile on the PC
- `remote_url` — `http://192.168.1.204:28999/<different-token>/mobile/index.html`,
  Mobile on the phone through the private Wi-Fi

Do not remove the tokens, substitute `localhost` on the phone, or use the
PC Web URL on port 28998. The phone and PC must use the same private subnet.
The mobile frontend may be viewed from a PC browser using the LAN URL for
testing, but that alone does not prove that an external phone can reach it.

## Windows Firewall

The Wi-Fi connection must be marked **Private**. Windows Firewall needs an
inbound TCP 28999 exception restricted to the private Wi-Fi subnet. Open
PowerShell **as administrator** and run:

```powershell
New-NetFirewallRule -DisplayName "Harness Web Mobile LAN (TCP 28999)" -Direction Inbound -Action Allow -Enabled True -Profile Private -Protocol TCP -LocalPort 28999 -LocalAddress 192.168.1.204 -RemoteAddress LocalSubnet
```

If the rule already exists, inspect it instead of creating duplicates.
Without administrator rights the command returns `Access is denied`.
Do not expose or port-forward this HTTP endpoint to the Internet.

## Data and synchronization

`--db-root D:\hhdatabase1` points to the **existing database location**.
The mobile launcher does not copy the database or create a synchronized
replica. A separate mobile runtime and an independently running PC runtime
do **not** exchange in-memory Session state, live stream events, or catalog
updates. Concurrent writing to the same SQLite data by independent owners
is not a substitute for synchronization and can cause locks or stale views;
avoid simultaneous edits to the same conversation until a deliberate
multi-process ownership mechanism is implemented.

## Development checks

```powershell
npm --prefix package/chat-workspace-mobile run typecheck
npm --prefix package/chat-workspace-mobile run build
npm --prefix host/web-mobile run build
npm --prefix host/web-mobile test
```

The browser tests exercise the navigation drawer, touch swipe, icon assets,
vendor selection, one original SDK ChatContainer and frontend request
contracts. An isolated real-Node runtime has also been tested via
`remote_url` on the PC Wi-Fi IP.
