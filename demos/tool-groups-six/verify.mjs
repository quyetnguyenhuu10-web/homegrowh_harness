import assert from 'node:assert/strict';
import { Browser, sleep } from '../../skill/taste-skill/skills/taste-skill/scripts/lib/cdp.mjs';

const browser = await Browser.launch({ width: 1440, height: 900 });
try {
  const page = await browser.newPage({ width: 1440, height: 900 });
  await page.goto('http://127.0.0.1:8796/', { settleMs: 200 });

  const initial = await page.eval(() => ({
    cards: document.querySelectorAll('.six-grid > article').length,
    variants: [...document.querySelectorAll('.six-grid > article')].map((e) => e.dataset.variant),
    frame: document.querySelector('#scrub').value,
    active: document.querySelectorAll('.variant-stack .st-running').length,
    failed: document.querySelectorAll('.variant-stack .st-failed').length,
  }));
  assert.equal(initial.cards, 6);
  assert.equal(new Set(initial.variants).size, 6);
  assert.equal(initial.frame, '9');
  assert.equal(initial.active, 1);
  assert.equal(initial.failed, 1);

  await page.eval(() => document.querySelector('#next').click());
  assert.equal(await page.eval(() => document.querySelector('#scrub').value), '10');

  await page.eval(() => document.querySelector('.variant-inspector [data-select="t04"]').click());
  assert.equal(await page.eval(() => document.querySelector('.variant-inspector .inspector-detail h3').textContent), 'Kiểm tra kiểu');

  await page.eval(() => document.querySelector('.variant-tree [data-phase="Khảo sát"]').click());
  assert.equal(await page.eval(() => document.querySelector('.variant-tree [data-phase="Khảo sát"]').getAttribute('aria-expanded')), 'false');

  await page.eval(() => {
    document.querySelector('#reset').click();
    document.querySelector('#speed').value = '375';
    document.querySelector('#play').click();
  });
  await sleep(500);
  const playingFrame = Number(await page.eval(() => document.querySelector('#scrub').value));
  assert.ok(playingFrame > 0, 'playing progresses from reset');
  await page.eval(() => document.querySelector('#play').click());

  await page.setViewport({ width: 390, height: 844, mobile: true });
  const mobile = await page.eval(() => ({
    horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    columns: getComputedStyle(document.querySelector('.six-grid')).gridTemplateColumns.split(' ').length,
  }));
  assert.equal(mobile.horizontalOverflow, false);
  assert.equal(mobile.columns, 1);
  assert.deepEqual(page.consoleErrors, []);
  console.log('PASS: 6 variants, shared playback, error state, selection, tree toggle, mobile layout, browser exceptions');
} finally {
  await browser.close();
}
