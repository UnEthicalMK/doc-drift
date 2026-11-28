import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evidenceText, formatInstant, localDay, safeLocale, safeTimeZone } from '../src/frontend/format.js';

// The real same-day case from the dev site: edited 18:59:00Z, moved 18:59:33Z.
const SAME_DAY = {
  signal: 'work-moved-on',
  message: 'PLAT-33510 moved to Done on 25 Nov 2026. This page was last edited 25 Nov 2026.',
  data: { key: 'PLAT-33510', status: 'Done', changedAt: '2026-11-25T18:59:33.064Z', lastEditedAt: '2026-11-25T18:59:00.677Z' },
};
const DIFFERENT_DAYS = {
  signal: 'work-moved-on',
  message: 'x',
  data: { key: 'PLAT-12', status: 'Done', changedAt: '2026-11-03T10:00:00.000Z', lastEditedAt: '2026-10-21T09:00:00.000Z' },
};

describe('evidenceText', () => {
  test('same local minute shows seconds, so the two never look identical (real dev-site case)', () => {
    const t = evidenceText(SAME_DAY, { locale: 'en-GB', timeZone: 'UTC' });
    assert.equal(t, 'PLAT-33510 moved to Done on 25 Nov 2026, 18:59:33. This page was last edited 25 Nov 2026, 18:59:00.');
  });

  test('same local day, different minutes, shows times without seconds', () => {
    const e = { ...SAME_DAY, data: { ...SAME_DAY.data, changedAt: '2026-11-25T20:15:00.000Z' } };
    assert.equal(
      evidenceText(e, { locale: 'en-GB', timeZone: 'UTC' }),
      'PLAT-33510 moved to Done on 25 Nov 2026, 20:15. This page was last edited 25 Nov 2026, 18:59.'
    );
  });

  test('India: same instants shown in IST (next day, still the same day as each other)', () => {
    const t = evidenceText(SAME_DAY, { locale: 'en-IN', timeZone: 'Asia/Kolkata' });
    assert.match(t, /26 Nov 2026/);
    assert.match(t, /12:29/);
  });

  test('different days show dates only', () => {
    const t = evidenceText(DIFFERENT_DAYS, { locale: 'en-GB', timeZone: 'UTC' });
    assert.equal(t, 'PLAT-12 moved to Done on 3 Nov 2026. This page was last edited 21 Oct 2026.');
  });

  test('a pair that is the same day in one zone but not another follows the viewer', () => {
    const e = {
      signal: 'work-moved-on',
      data: { key: 'A-1', status: 'Done', changedAt: '2026-11-25T23:30:00.000Z', lastEditedAt: '2026-11-25T22:00:00.000Z' },
    };
    assert.match(evidenceText(e, { locale: 'en-GB', timeZone: 'UTC' }), /23:30/); // same UTC day -> times
    // In Kolkata 22:00Z is 26 Nov 03:30 and 23:30Z is 26 Nov 05:00 -> still same day -> times
    assert.match(evidenceText(e, { locale: 'en-GB', timeZone: 'Asia/Kolkata' }), /05:00/);
    // In New York 22:00Z is 25 Nov 17:00 and 23:30Z is 25 Nov 18:30 -> same day -> times
    const ny = { ...e, data: { ...e.data, changedAt: '2026-11-26T05:30:00.000Z' } }; // NY: 26 Nov 00:30 vs 25 Nov 17:00
    assert.doesNotMatch(evidenceText(ny, { locale: 'en-GB', timeZone: 'America/New_York' }), /\d{2}:\d{2}/);
  });

  test('incident text uses times when it falls on the edit day', () => {
    const e = { signal: 'incident-cited', data: { key: 'INC-1', createdAt: '2026-11-25T20:00:00.000Z', lastEditedAt: '2026-11-25T18:00:00.000Z' } };
    assert.equal(evidenceText(e, { locale: 'en-GB', timeZone: 'UTC' }), 'INC-1 linked this page on 25 Nov 2026, 20:00. No edits since.');
  });

  test('old rows without raw timestamps fall back to the stored message', () => {
    assert.equal(evidenceText({ signal: 'work-moved-on', message: 'stored text', data: {} }), 'stored text');
    assert.equal(evidenceText({ signal: 'broken-reference', message: 'Links to PLAT-9, which no longer exists.' }), 'Links to PLAT-9, which no longer exists.');
  });
});

describe('locale and time zone safety', () => {
  test('Forge-style underscores are accepted', () => {
    assert.equal(safeLocale('en_US'), 'en-US');
  });

  test('bad values fall back instead of throwing', () => {
    assert.equal(safeLocale('not a locale!!'), 'en-GB');
    assert.equal(safeLocale(undefined), 'en-GB');
    assert.equal(safeTimeZone('Mars/Olympus'), 'UTC');
    assert.equal(safeTimeZone(undefined), 'UTC');
    assert.equal(formatInstant('2026-11-25T18:59:33Z', { locale: '??', timeZone: 'Nowhere' }), '25 Nov 2026');
  });

  test('invalid dates format to an empty string', () => {
    assert.equal(formatInstant('nope'), '');
    assert.equal(localDay('nope', 'UTC'), null);
  });
});
