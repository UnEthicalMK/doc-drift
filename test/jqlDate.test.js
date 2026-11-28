import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jqlDate } from '../src/backend/jira/index.js';

const NOW = Date.parse('2026-11-27T06:50:00.000Z');

test('jqlDate is a relative minute bound, so the Jira user timezone cannot shift it', () => {
  // An incident at 06:42:49Z on a UTC-5 site was missed by "2026/11/27 06:42".
  assert.equal(jqlDate('2026-11-27T06:42:45.000Z', NOW), '-9m');
  assert.equal(jqlDate('2026-11-27T06:49:00.000Z', NOW), '-2m');
});

test('jqlDate never returns zero minutes and rejects bad input', () => {
  assert.equal(jqlDate('2026-11-27T06:50:00.000Z', NOW), '-1m');
  assert.equal(jqlDate('2026-11-27T07:00:00.000Z', NOW), '-1m');
  assert.throws(() => jqlDate('nope', NOW));
});
