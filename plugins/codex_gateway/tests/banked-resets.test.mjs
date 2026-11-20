import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownedCodexReset, requestCodexReset } from '../dist/backend/plugin.public.mjs';
import { createGateway } from '../dist/backend/plugin.public.mjs';
const accountId = 'a'.repeat(64), requestId = '12345678-1234-4234-8234-123456789012';
const owner = { access: async id => { assert.equal(id, accountId); return { token: 'test-oauth', accountId: 'upstream-account' }; }, load: async () => {}, status: () => ({ activeAccountId: null }) };
const details = { available_count: 2, credits: [{ id: 'credit-1', status: 'available', title: 'Full reset', expires_at: '2027-01-01T00:00:00Z' }, { id: 'spent', status: 'redeemed' }] };
test('reset details and consume use exact WHAM contract and account OAuth; reading never consumes', async () => {
 const calls = [];
 const fetchImpl = async (url, options) => {
  calls.push({ url, options });
  assert.equal(options.headers.Authorization, 'Bearer test-oauth');
  assert.equal(options.headers['ChatGPT-Account-Id'], 'upstream-account');
  return Response.json(options.method === 'POST' ? { code: 'reset' } : details);
 };
 const value = await ownedCodexReset({ credentialManager: owner, accountId, fetchImpl });
 assert.equal(value.availableCount, 2); assert.equal(value.credits.length, 1);
 assert.match(value.requestId, /^[a-f0-9-]{36}$/);
 assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits');
 assert.equal(calls[0].options.method, 'GET');
 const result = await ownedCodexReset({ credentialManager: owner, accountId, consume: true, requestId, creditId: 'credit-1', fetchImpl });
 assert.equal(result.code, 'reset');
 assert.equal(calls[1].url, calls[0].url + '/consume');
 assert.deepEqual(JSON.parse(calls[1].options.body), { redeem_request_id: requestId, credit_id: 'credit-1' });
});
test('reset result codes are not conflated and unknown/non-JSON/error results fail without retry', async () => {
 for (const code of ['already_redeemed', 'no_credit', 'nothing_to_reset'])
  assert.equal((await ownedCodexReset({ credentialManager: owner, accountId, consume: true, requestId, creditId: 'credit-1', fetchImpl: async () => Response.json({ code }) })).code, code);
 let calls = 0;
 await assert.rejects(ownedCodexReset({ credentialManager: owner, accountId, consume: true, requestId, creditId: 'credit-1', fetchImpl: async () => { calls++; throw new Error('connection lost'); } }), error => error.type === 'network_error' && error.causes.length === 1);
 assert.equal(calls, 1);
 await assert.rejects(ownedCodexReset({ credentialManager: owner, accountId, fetchImpl: async () => new Response('secret-body', { status: 403 }) }), error => error.type === 'http_error' && !JSON.stringify(error).includes('secret-body'));
 await assert.rejects(ownedCodexReset({ credentialManager: owner, accountId, fetchImpl: async () => new Response('not json') }), error => error.type === 'protocol_error' && error.causes.length === 1);
 await assert.rejects(ownedCodexReset({ credentialManager: owner, accountId, consume: true, requestId: '', creditId: '', fetchImpl: async () => { throw Error('must not fetch'); } }), error => error.type === 'validation_error');
});
test('authenticated gateway reset routes reach the live credential owner without selecting accounts', async () => {
 const key = 'test-reset-local-key-at-least-thirty-two-characters';
 let upstream = 0;
 const gateway = createGateway({ apiKey: key, port: 0, websocketMode: 'off', credentialManager: owner,
  fetchImpl: async (_url, options) => { upstream++; return Response.json(options.method === 'POST' ? { code: 'reset' } : details); } });
 try {
  const started = await gateway.start(); const port = new URL(started.endpoint).port;
  assert.equal((await requestCodexReset({ accountId, key, port })).availableCount, 2);
  assert.equal((await requestCodexReset({ accountId, key, port, consume: true, requestId, creditId: 'credit-1' })).code, 'reset');
  const denied = await fetch(`http://127.0.0.1:${port}/v1/resets?accountId=${accountId}`);
  assert.equal(denied.status, 401); assert.equal(upstream, 2);
 } finally { await gateway.stop(); }
});
