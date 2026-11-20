import assert from 'node:assert/strict';
import test from 'node:test';
import {isChatUIProps, isChatUIAction} from '../dist/chat_ui.js';

const icon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"/>');
const props = () => ({
  label: 'Codex', value: 'navigation', expanded: true, x: 10, y: 10, brandIcon: icon,
  items: [
    {id: 'accounts', label: 'Quản lý tài khoản', icon},
    {id: 'navigation', label: 'Điều hướng', icon},
  ],
});

test('inline account indicator permits loading and actual quota percentages', () => {
  const value = props();
  value.items[0].indicator = {status: 'loading'};
  assert.equal(isChatUIProps(value), true);
  value.items[0].indicator = {status: 'connected', initial: 'Q', quota: [
    {label: '5 giờ', remainingPercent: 80},
    {label: '7 ngày', remainingPercent: 35},
  ]};
  assert.equal(isChatUIProps(value), true);
  value.items[0].indicator.quota = [{label: '30 ngày', remainingPercent: 49}];
  assert.equal(isChatUIProps(value), true);
  value.items[0].indicator.quota[0].remainingPercent = 101;
  assert.equal(isChatUIProps(value), false);
});

test('native account double-click is accepted only for an account-bearing pill', () => {
  const value = props();
  assert.equal(isChatUIAction({action: 'account-double-click'}, value), true);
  value.items = value.items.filter(item => item.id !== 'accounts');
  assert.equal(isChatUIProps(value), true);
  assert.equal(isChatUIAction({action: 'account-double-click'}, value), false);
});

