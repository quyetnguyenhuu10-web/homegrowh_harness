import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../dist/plugin_language.static.browser.js', import.meta.url), 'utf8');
function fixture() {
  const observers = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(root, options) { this.root = root; this.options = options; }
    disconnect() { this.disconnected = true; }
  }
  const scope = { MutationObserver: Observer };
  runInNewContext(source, scope);
  return { language: scope.createStaticPanelLanguage({ vi: { greeting: 'Xin chào' }, en: { greeting: 'Hello' } }), observers };
}

test('standalone browser artifact keeps its global factory, locale and exact-label translation', () => {
  const { language } = fixture();
  assert.equal(language.current(), 'vi');
  assert.equal(language.translate('greeting'), 'Xin chào');
  assert.equal(language.translate('unknown'), 'unknown');
  language.language.setLocale('en');
  assert.equal(language.current(), 'en');
  assert.equal(language.translate('greeting'), 'Hello');
  assert.throws(() => language.language.setLocale('invalid'), /Unsupported plugin locale/);
  assert.equal(language.current(), 'en');
});

test('attached text follows locale changes and disposer disconnects its observer', () => {
  const { language, observers } = fixture();
  const root = { nodeType: 3, data: 'Hello', parentElement: null };
  const dispose = language.attach(root);
  assert.equal(root.data, 'Xin chào');
  assert.equal(observers.length, 1);
  assert.equal(observers[0].root, root);
  language.language.setLocale('en');
  assert.equal(root.data, 'Hello');
  dispose();
  assert.equal(observers[0].disconnected, true);
  language.language.setLocale('vi');
  assert.equal(root.data, 'Hello');
});

test('protected model/code text is not translated', () => {
  const { language } = fixture();
  const root = { nodeType: 3, data: 'Hello', parentElement: { closest: () => ({}) } };
  const dispose = language.attach(root);
  assert.equal(root.data, 'Hello');
  language.language.setLocale('en');
  assert.equal(root.data, 'Hello');
  dispose();
});
