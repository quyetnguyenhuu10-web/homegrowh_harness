import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createMonotonicHeight } from '../dist/presentation/chat_container/monotonic_height.js'
import { createPageBoundaryLatch } from '../dist/presentation/chat_container/page_boundary_latch.js'
import { capturePageAnchor, pageAnchorTarget, createScrollCorrectionTracker } from '../dist/presentation/chat_container/page_anchor.js'
import { scrollEdgeReached, wheelPixels } from '../dist/presentation/chat_container/wheel_scroll.js'

test('public locale API and independently mounted renderers share one reactive store', () => {
  // Node ESM intentionally does not transform the SDK's JSON module imports;
  // the packed SDK/browser entry is exercised through the project's Bun runtime.
  const child = spawnSync('bun', ['-e', `
    import assert from 'node:assert/strict'
    import {createElement} from 'react'
    import {renderToStaticMarkup} from 'react-dom/server'
    import * as pub from './dist/i18n/locale.public.js'
    import * as store from './dist/i18n/locale.shared_leaf.js'
    for (const key of ['getLocale','setLocale','subscribeLocale','translate','useLocale'])
      assert.strictEqual(pub[key],store[key],key)
    const first = pub.getLocale()
    const changes=[]
    const stop=pub.subscribeLocale(()=>changes.push(store.getLocale()))
    function Localized(){const {locale,t}=store.useLocale()
      return createElement('span',{lang:locale},t('personalization.languageTitle'))}
    try {
      pub.setLocale('en')
      assert.equal(store.getLocale(),'en')
      assert.equal(renderToStaticMarkup(createElement(Localized)),'<span lang="en">Display language</span>')
      pub.setLocale('en')
      pub.setLocale('vi')
      assert.deepEqual(changes,first==='en'?['vi']:['en','vi'])
      assert.equal(renderToStaticMarkup(createElement(Localized)),
        '<span lang="vi">'+store.translate('personalization.languageTitle')+'</span>')
      assert.equal(store.translate('tool.search.matches',{count:3}).includes('3'),true)
    } finally {stop();pub.setLocale(first)}
    process.stdout.write('single-locale-store-ok')
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)),
    encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  assert.match(child.stdout, /single-locale-store-ok/)
})

test('Host language bridge installs once and keeps DOM lang/event semantics', () => {
  const child = spawnSync('bun', ['-e', `
    import assert from 'node:assert/strict'
    class HostLanguageEvent extends Event {
      constructor(name, options) { super(name); this.detail = options?.detail }
    }
    globalThis.CustomEvent = HostLanguageEvent
    globalThis.window = new EventTarget()
    globalThis.document = { documentElement: { lang: '' } }
    const events=[]
    window.addEventListener('hh:language-changed',event=>events.push(event.detail?.locale))
    const pub = await import('./dist/i18n/locale.public.js')
    await import('./dist/i18n/locale.shared_leaf.js')
    assert.equal(document.documentElement.lang,'vi')
    window.dispatchEvent(new HostLanguageEvent('hh:host-language',{detail:{locale:'en'}}))
    assert.equal(pub.getLocale(),'en')
    assert.equal(document.documentElement.lang,'en')
    window.dispatchEvent(new HostLanguageEvent('hh:host-language',{detail:{locale:'en'}}))
    window.dispatchEvent(new HostLanguageEvent('hh:host-language',{detail:{locale:'xx'}}))
    assert.deepEqual(events,['en'])
    process.stdout.write('host-language-bridge-ok')
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)),
    encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  assert.match(child.stdout, /host-language-bridge-ok/)
})

test('scroll policies retain unique page claims, exact anchors, monotonic floor and wheel geometry', () => {
  const latch = createPageBoundaryLatch()
  assert.equal(latch.claim('older', 'row-a'), true)
  assert.equal(latch.claim('older', 'row-a'), false)
  latch.rejected('older')
  assert.equal(latch.claim('older', 'row-a'), true)
  latch.mounted('row-b', 'row-z')
  assert.equal(latch.claim('older', 'row-b'), true)

  const anchor = capturePageAnchor([
    { id: 'row-a', top: -45, bottom: 5 },
    { id: 'row-b', top: 5, bottom: 50 },
  ], 70, 400)
  assert.equal(anchor?.candidates[0]?.id, 'row-a')
  assert.equal(pageAnchorTarget(anchor, id => id === 'row-a' ? 20 : undefined, 400, 900), 465)
  const corrections = createScrollCorrectionTracker()
  corrections.record(465)
  assert.equal(corrections.matches(465), true)
  assert.equal(corrections.matches(490), false)
  assert.equal(scrollEdgeReached(1.7, 1000, 'older'), true)
  assert.equal(scrollEdgeReached(3, 1000, 'older'), false)
  assert.equal(scrollEdgeReached(999.8, 1000, 'newer'), true)
  assert.equal(scrollEdgeReached(990, 1000, 'newer'), false)
  assert.equal(wheelPixels(2, 1, 500), 32)

  const style = { minHeight: '', removeProperty(key) { assert.equal(key, 'min-height'); this.minHeight = '' } }
  const element = { scrollHeight: 125, style }
  const floor = createMonotonicHeight(element)
  floor.capture()
  assert.equal(style.minHeight, 'max(100%, 125px)')
  element.scrollHeight = 100
  floor.capture()
  assert.equal(style.minHeight, 'max(100%, 125px)')
  floor.reset()
  assert.equal(style.minHeight, '')
})
