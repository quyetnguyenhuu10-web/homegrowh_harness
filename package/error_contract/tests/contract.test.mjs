import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as canonical from '../dist/error.public.js';
import * as legacy from '../error.mjs';
import * as published from '@hh/error-contract';

const context = { source: 'fixture', operation: 'capture' };
const envelope = () => ({ ...context, type: 'test', message: 'original', data: [], causes: [] });

test('published and legacy entries share canonical functions and HHError identity', () => {
  for (const name of ['encodeValue', 'is_hh_error', 'normalize_error']) {
    assert.equal(legacy[name], canonical[name]);
    assert.equal(published[name], canonical[name]);
  }
  const value = envelope();
  assert.equal(canonical.normalize_error(value, context), value);
  assert.equal(canonical.is_hh_error(value), true);
  assert.equal(canonical.is_hh_error({ ...value, extra: 1 }), false);
  value.causes.push(value);
  assert.equal(canonical.is_hh_error(value), false);
});

test('encoding preserves explicit non-JSON values, references and descriptors', () => {
  const input = { bigint: 17n, missing: undefined, nan: NaN, infinity: Infinity,
    symbol: Symbol.for('fixture'), date: new Date('2024-01-01T00:00:00Z'),
    map: new Map([['a', 1]]), set: new Set([2]) };
  input.self = input;
  let accesses = 0;
  Object.defineProperty(input, 'accessor', { enumerable: true, get() { ++accesses; throw Error('no'); } });
  const encoded = canonical.encodeValue(input);
  assert.equal(accesses, 0);
  assert.deepEqual(encoded.bigint, { value_type: 'bigint', value: '17' });
  assert.deepEqual(encoded.missing, { value_type: 'undefined' });
  assert.deepEqual(encoded.nan, { value_type: 'number', value: 'NaN' });
  assert.deepEqual(encoded.infinity, { value_type: 'number', value: 'Infinity' });
  assert.deepEqual(encoded.symbol, { value_type: 'symbol', description: 'fixture', key: 'fixture' });
  assert.deepEqual(encoded.self, { $ref: '$' });
  assert.equal(encoded.accessor.value_type, 'accessor');
  assert.deepEqual(encoded.map, { value_type: 'Map', entries: [['a', 1]] });
  assert.deepEqual(encoded.set, { value_type: 'Set', values: [2] });
  assert.equal(encoded.date.value, '2024-01-01T00:00:00.000Z');
});

test('normalization preserves native error categories and structured causes', () => {
  const syntax = new SyntaxError('bad JSON');
  assert.equal(canonical.normalize_error(syntax, context).type, 'protocol_error');
  const system = Object.assign(new Error('denied'), { errno: 5, syscall: 'open' });
  assert.equal(canonical.normalize_error(system, context).type, 'system_error');
  const value = new AggregateError([syntax, system], 'multiple', { cause: envelope() });
  const normalized = canonical.normalize_error(value, { ...context, data: [{ request: 1 }] });
  assert.equal(normalized.type, 'aggregate_error');
  assert.equal(normalized.message, 'multiple');
  assert.equal(normalized.causes.length, 3);
  assert.equal(canonical.is_hh_error(normalized), true);
  assert.deepEqual(normalized.data[1], { request: 1 });
});

test('cyclic causes and failed inspection remain structured without invoking own getters', () => {
  let accesses = 0;
  const value = new Error('loop');
  value.cause = value;
  Object.defineProperty(value, 'hostile', { get() { ++accesses; throw Error('no'); } });
  const normalized = canonical.normalize_error(value, context);
  assert.equal(accesses, 0);
  assert.equal(normalized.causes.length, 0);
  assert.deepEqual(normalized.data.at(-1), { field: 'cause', $ref: '$' });
  const proxy = new Proxy({}, { ownKeys() { throw new Error('inspection failed'); } });
  const failure = canonical.normalize_error(proxy, context);
  assert.equal(canonical.is_hh_error(failure), true);
  assert.equal(failure.causes[0].message, 'inspection failed');
});
