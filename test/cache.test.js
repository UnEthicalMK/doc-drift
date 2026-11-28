import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cached } from '../src/backend/scan/signals.js';
import { memoryStore } from './helpers.js';

const T0 = Date.parse('2026-11-28T07:00:00.000Z');
const counter = (values) => {
  let i = 0;
  const load = async () => values[Math.min(i++, values.length - 1)];
  load.calls = () => i;
  return load;
};

test('a non-empty value is reused for a day, then reloaded', async () => {
  const store = memoryStore();
  const load = counter([['10006'], ['10006', '10037']]);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 }), ['10006']);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 + 23 * 3600e3 }), ['10006']);
  assert.equal(load.calls(), 1);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 + 25 * 3600e3 }), ['10006', '10037']);
});

test('an empty value (e.g. no JSM project yet) is retried after 10 minutes', async () => {
  const store = memoryStore();
  const load = counter([[], ['10007']]);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 }), []);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 + 5 * 60e3 }), []);
  assert.deepEqual(await cached(store, 'k', load, { now: () => T0 + 11 * 60e3 }), ['10007']);
});

test('an old raw cached value (before timestamps) is treated as stale', async () => {
  const store = memoryStore();
  await store.setState('k', []);
  assert.deepEqual(await cached(store, 'k', counter([['10007']]), { now: () => T0 }), ['10007']);
});
