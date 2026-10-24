# Ngủ ngon / Little Night

A self-contained animated night-sky panel with a sleeping cat, breathing cue,
and a quiet synthesized lullaby. No external assets, requests, credentials,
model registration, or new third-party packages.

- Logic: Host-owned **process**, serial API calls; view: `right.panel`.
- APIs: get_error, describe, open, close; all state/resources instance-owned.
- Backend serves three built assets only on 127.0.0.1 under a random prefix.
- Renderer owns presentation, Web Audio oscillators, volume and a 5/15/30-minute
  sleep timer. Audio requires an explicit click and starts at 25% of a low-gain bus.
  Background audio is enabled by default: hiding/minimizing Harness or opening
  another application does not stop playback. The checkbox opts out of playback
  while the document is hidden; changing it while hidden applies immediately.
- `switchLifecycle: retain` lets Host park/restore the panel and its AudioContext
  across panel/conversation switches. Switches do not create duplicate players.
  Return to Ngủ ngon to stop playback. Uninstall/reload/shutdown still dispose
  audio resources; no independent player survives exiting Harness.
- Animations pause while the document is hidden; the sleep timer still applies.
  Reduced-motion preference respected; separate animation pause button.
- Disposer closes AudioContext and clears audio scheduling/countdown timers.
  Backend close stops its HTTP server. No OS sleep/shutdown operation.

Build: `npm --prefix plugins/good-night run build`
Tests: `npm --prefix plugins/good-night test`
Publish/install through ExtensionDeploy; do not edit Host or configs/extension.toml.
