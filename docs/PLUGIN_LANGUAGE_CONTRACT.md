# Plugin-owned display language

## Ownership

- Desktop Host owns the current locale code (vi / en) and broadcasts it.
- Each embedded plugin owns src/i18n/vi.json and src/i18n/en.json with identical
  keys. The Host must never store or inspect plugin translations.
- Chat Workspace owns all native Tool UI presentation labels. Raw tool calls,
  tool results, terminal streams, paths, model text, and database events are
  never modified when changing display language.

## Renderer-facing language API

Plugins register an optional language property with their existing
hostViewRegistry contribution before mount. Its setLocale(locale) function
accepts only vi or en. The Host invokes this API before mount and again when
the user changes language, including for retained and parked panels.

The shared browser adapter is in:
package/desktop_protocol/src/plugin_language.public.ts

Plugins may instead use their own state mechanism as long as the registered
language API refreshes their UI from their plugin-owned dictionaries. Unmount
must release subscriptions, observers and timers. A plugin without this
optional API continues to mount as previously.

The Chat Workspace language selector persists hh.ui.locale and invokes
desktopNative.setLanguage(locale). Host owns the current language code and
publishes it to plugin instances. It does not own their display text.

## Regression checks

- bun test host/desktop/test/plugin-language-contract.test.ts
- bun test plugins/chat-workspace/test/tool-language.test.tsx
- node host/desktop/test/view-contributions-multi-retain.browser.cjs
