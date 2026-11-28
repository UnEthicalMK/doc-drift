import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  scorePage,
  collectEvidence,
  parseTimestamp,
  colourFor,
  badgeLabel,
  DEFAULT_POINTS,
} from '../src/backend/signals/score.js';

const EDITED = '2026-10-21T09:00:00.000Z';

const page = (over = {}) => ({
  pageId: '3801089',
  lastEditedAt: EDITED,
  ownerAccountId: '712020:owner',
  labels: [],
  mentionedIssues: [],
  incidentLinks: [],
  ownerActive: true,
  ownerInSpaceTeam: null,
  brokenRefs: [],
  inboundLinkCount: 0,
  confirmations: [],
  ...over,
});

const issue = (key, statusCategory, statusCategoryChangedAt, exists = true) => ({
  key,
  statusCategory,
  statusCategoryChangedAt,
  exists,
});

describe('parseTimestamp', () => {
  test('parses Jira offsets without a colon', () => {
    assert.equal(parseTimestamp('2026-11-22T15:49:32.844-0500'), Date.parse('2026-11-22T20:49:32.844Z'));
    assert.equal(parseTimestamp('2026-11-22T15:49:32.844+0530'), Date.parse('2026-11-22T10:19:32.844Z'));
  });
  test('parses Z and colon offsets', () => {
    assert.equal(parseTimestamp('2026-11-22T20:49:32Z'), Date.parse('2026-11-22T20:49:32Z'));
    assert.equal(parseTimestamp('2026-11-22T15:49:32-05:00'), Date.parse('2026-11-22T20:49:32Z'));
  });
  test('rejects missing, zoneless and garbage values', () => {
    for (const v of [null, undefined, '', 'yesterday', '2026-11-22', '2026-11-22T15:49:32', NaN]) {
      assert.ok(Number.isNaN(parseTimestamp(v)), `expected NaN for ${v}`);
    }
  });
});

describe('Work moved on', () => {
  test('30 points when the issue is now Done', () => {
    const r = scorePage(page({ mentionedIssues: [issue('PLAT-12', 'done', '2026-11-03T10:00:00.000Z')] }));
    assert.equal(r.score, 30);
    assert.equal(r.colour, 'red');
    assert.equal(r.label, 'Drifted: 1 reason');
    assert.deepEqual(r.evidence[0], {
      id: 'moved:PLAT-12:2026-11-03T10:00:00.000Z',
      signal: 'work-moved-on',
      points: 30,
      message: 'PLAT-12 moved to Done on 3 Nov 2026. This page was last edited 21 Oct 2026.',
      links: [{ kind: 'issue', key: 'PLAT-12' }],
      data: { key: 'PLAT-12', status: 'Done', changedAt: '2026-11-03T10:00:00.000Z', lastEditedAt: '2026-10-21T09:00:00.000Z' },
    });
  });

  test('15 points for any other category change', () => {
    const r = scorePage(page({ mentionedIssues: [issue('PLAT-13', 'indeterminate', '2026-11-03T10:00:00.000Z')] }));
    assert.equal(r.score, 15);
    assert.equal(r.colour, 'amber');
    assert.equal(r.label, 'Check: 1 reason');
    assert.match(r.evidence[0].message, /moved to In Progress/);
  });

  test('accepts status category as a name or an object', () => {
    const r = scorePage(
      page({
        mentionedIssues: [
          issue('A-1', 'Done', '2026-11-03T10:00:00Z'),
          issue('A-2', { key: 'done', name: 'Done' }, '2026-11-03T10:00:00Z'),
          issue('A-3', { key: 'new', name: 'To Do' }, '2026-11-03T10:00:00Z'),
        ],
      })
    );
    assert.deepEqual(
      r.evidence.map((e) => e.points),
      [30, 30, 15]
    );
  });

  test('no points when the change happened before the last edit', () => {
    const r = scorePage(page({ mentionedIssues: [issue('PLAT-12', 'done', '2026-10-01T00:00:00Z')] }));
    assert.equal(r.score, 0);
    assert.equal(r.colour, 'green');
    assert.equal(r.label, 'No drift found');
  });

  test('equal timestamps do not count as "after"', () => {
    const r = scorePage(page({ mentionedIssues: [issue('PLAT-12', 'done', EDITED)] }));
    assert.equal(r.score, 0);
  });

  test('compares instants across time zones, not wall-clock text', () => {
    // Page edited 21:00 UTC; issue changed 16:30 -0500 = 21:30 UTC, i.e. after.
    const r = scorePage(
      page({
        lastEditedAt: '2026-11-22T21:00:00.000Z',
        mentionedIssues: [issue('PLAT-1', 'done', '2026-11-22T16:30:00.000-0500')],
      })
    );
    assert.equal(r.score, 30);
    assert.equal(r.evidence[0].id, 'moved:PLAT-1:2026-11-22T21:30:00.000Z');

    // Same wall-clock text in +0530 is 11:00 UTC, i.e. before the edit.
    const r2 = scorePage(
      page({
        lastEditedAt: '2026-11-22T21:00:00.000Z',
        mentionedIssues: [issue('PLAT-1', 'done', '2026-11-22T16:30:00.000+0530')],
      })
    );
    assert.equal(r2.score, 0);
  });

  test('the same instant in different offsets gives the same evidence id', () => {
    const a = collectEvidence(page({ mentionedIssues: [issue('PLAT-1', 'done', '2026-11-22T15:49:32.844-0500')] }));
    const b = collectEvidence(page({ mentionedIssues: [issue('PLAT-1', 'done', '2026-11-22T20:49:32.844Z')] }));
    assert.equal(a[0].id, b[0].id);
  });

  test('unknown dates score nothing', () => {
    const r = scorePage(
      page({
        lastEditedAt: null,
        mentionedIssues: [issue('PLAT-1', 'done', '2026-11-22T15:49:32.844-0500')],
      })
    );
    assert.equal(r.score, 0);
    const r2 = scorePage(page({ mentionedIssues: [issue('PLAT-1', 'done', null)] }));
    assert.equal(r2.score, 0);
  });
});

describe('Incident cited it', () => {
  test('25 per incident raised after the last edit', () => {
    const r = scorePage(
      page({
        incidentLinks: [
          { key: 'INC-42', createdAt: '2026-11-10T08:00:00Z' },
          { key: 'INC-43', createdAt: '2026-11-11T08:00:00Z' },
        ],
      })
    );
    assert.equal(r.score, 50);
    assert.deepEqual(
      r.evidence.map((e) => e.id),
      ['incident:INC-42', 'incident:INC-43']
    );
    assert.equal(r.evidence[0].message, 'INC-42 linked this page on 10 Nov 2026. No edits since.');
  });

  test('ignores incidents before the last edit and duplicates', () => {
    const r = scorePage(
      page({
        incidentLinks: [
          { key: 'INC-1', createdAt: '2026-10-01T00:00:00Z' },
          { key: 'INC-2', createdAt: '2026-11-01T00:00:00Z' },
          { key: 'INC-2', createdAt: '2026-11-01T00:00:00Z' },
          { key: 'INC-3', createdAt: EDITED },
        ],
      })
    );
    assert.deepEqual(
      r.evidence.map((e) => e.id),
      ['incident:INC-2']
    );
  });
});

describe('Owner gone', () => {
  test('deactivated owner scores 20', () => {
    const r = scorePage(page({ ownerActive: false }));
    assert.equal(r.score, 20);
    assert.equal(r.evidence[0].id, 'owner:712020:owner:deactivated');
  });

  test('owner no longer in a space team scores 20', () => {
    const r = scorePage(page({ ownerInSpaceTeam: false }));
    assert.equal(r.score, 20);
    assert.equal(r.evidence[0].id, 'owner:712020:owner:left-team');
  });

  test('null (unknown) team membership scores nothing', () => {
    assert.equal(scorePage(page({ ownerInSpaceTeam: null })).score, 0);
    assert.equal(scorePage(page({ ownerInSpaceTeam: undefined, ownerActive: undefined })).score, 0);
  });

  test('deactivated and out of team counts once', () => {
    const r = scorePage(page({ ownerActive: false, ownerInSpaceTeam: false }));
    assert.equal(r.score, 20);
    assert.equal(r.evidence.length, 1);
  });

  test('no owner means no owner evidence', () => {
    assert.equal(scorePage(page({ ownerAccountId: null, ownerActive: false })).score, 0);
  });
});

describe('Broken references', () => {
  test('10 each, at most 20, extra items listed with 0 points', () => {
    const r = scorePage(page({ brokenRefs: ['PLAT-9', 'PLAT-10', { kind: 'page', id: '123', title: 'Old runbook' }] }));
    assert.equal(r.score, 20);
    assert.deepEqual(
      r.evidence.map((e) => [e.id, e.points]),
      [
        ['broken:issue:PLAT-9', 10],
        ['broken:issue:PLAT-10', 10],
        ['broken:page:123', 0],
      ]
    );
    assert.equal(r.evidence[2].message, 'Links to "Old runbook", which no longer exists.');
    assert.equal(r.label, 'Check: 3 reasons');
  });

  test('a mentioned issue that no longer exists is a broken reference, not work moved on', () => {
    const r = scorePage(
      page({
        mentionedIssues: [issue('PLAT-9', 'done', '2026-11-03T00:00:00Z', false)],
        brokenRefs: ['PLAT-9'],
      })
    );
    assert.deepEqual(
      r.evidence.map((e) => e.id),
      ['broken:issue:PLAT-9']
    );
    assert.equal(r.score, 10);
  });
});

describe('Totals, cap and colours', () => {
  test('sums signals and caps at 100', () => {
    const r = scorePage(
      page({
        mentionedIssues: [issue('P-1', 'done', '2026-11-03T00:00:00Z'), issue('P-2', 'done', '2026-11-04T00:00:00Z')],
        incidentLinks: [{ key: 'INC-1', createdAt: '2026-11-05T00:00:00Z' }],
        ownerActive: false,
        brokenRefs: ['P-9', 'P-10'],
      })
    );
    // 30 + 30 + 25 + 20 + 20 = 125 -> 100
    assert.equal(r.score, 100);
    assert.equal(r.colour, 'red');
    assert.equal(r.label, 'Drifted: 6 reasons');
  });

  test('colour thresholds: 0 green, 1-29 amber, 30+ red', () => {
    assert.equal(colourFor(0), 'green');
    assert.equal(colourFor(1), 'amber');
    assert.equal(colourFor(29), 'amber');
    assert.equal(colourFor(30), 'red');
    assert.equal(colourFor(100), 'red');
  });

  test('badge labels', () => {
    assert.equal(badgeLabel('green', 0), 'No drift found');
    assert.equal(badgeLabel('amber', 1), 'Check: 1 reason');
    assert.equal(badgeLabel('red', 2), 'Drifted: 2 reasons');
  });

  test('blast radius is reported but never scored', () => {
    const r = scorePage(page({ inboundLinkCount: 14 }));
    assert.equal(r.score, 0);
    assert.equal(r.blastRadius, 14);
  });

  test('point values come from one config object and can be overridden', () => {
    const snap = page({ mentionedIssues: [issue('P-1', 'done', '2026-11-03T00:00:00Z')] });
    assert.equal(scorePage(snap, { points: { workMovedDone: 40 } }).score, 40);
    assert.equal(DEFAULT_POINTS.workMovedDone, 30);
    assert.ok(Object.isFrozen(DEFAULT_POINTS));
  });
});

describe('drift-ignore label', () => {
  test('green with no evidence, whatever the signals', () => {
    const r = scorePage(page({ labels: ['runbook', 'Drift-Ignore'], ownerActive: false, brokenRefs: ['X-1'] }));
    assert.equal(r.score, 0);
    assert.equal(r.colour, 'green');
    assert.deepEqual(r.evidence, []);
    assert.equal(r.ignored, true);
  });

  test('accepts label objects from the Confluence API', () => {
    assert.equal(scorePage(page({ labels: [{ name: 'drift-ignore' }], ownerActive: false })).ignored, true);
  });
});

describe('"Still accurate" confirmations', () => {
  const snap = page({
    mentionedIssues: [issue('PLAT-12', 'done', '2026-11-03T10:00:00.000Z')],
    incidentLinks: [{ key: 'INC-42', createdAt: '2026-11-10T08:00:00Z' }],
  });

  test('suppress exactly the confirmed evidence', () => {
    const r = scorePage({ ...snap, confirmations: ['moved:PLAT-12:2026-11-03T10:00:00.000Z'] });
    assert.equal(r.score, 25);
    assert.deepEqual(
      r.evidence.map((e) => e.id),
      ['incident:INC-42']
    );
    assert.deepEqual(
      r.suppressed.map((e) => e.id),
      ['moved:PLAT-12:2026-11-03T10:00:00.000Z']
    );
  });

  test('confirming everything turns the page green', () => {
    const r = scorePage({ ...snap, confirmations: ['moved:PLAT-12:2026-11-03T10:00:00.000Z', 'incident:INC-42'] });
    assert.equal(r.score, 0);
    assert.equal(r.colour, 'green');
  });

  test('new evidence re-triggers after a confirmation', () => {
    // The issue moved again (new change date) after the owner confirmed.
    const r = scorePage({
      ...snap,
      mentionedIssues: [issue('PLAT-12', 'done', '2026-11-20T10:00:00.000Z')],
      confirmations: ['moved:PLAT-12:2026-11-03T10:00:00.000Z', 'incident:INC-42'],
    });
    assert.equal(r.score, 30);
    assert.equal(r.evidence[0].id, 'moved:PLAT-12:2026-11-20T10:00:00.000Z');
  });

  test('a confirmed broken reference frees the budget for the others', () => {
    const r = scorePage(page({ brokenRefs: ['AB-1', 'AB-2', 'AB-3'], confirmations: ['broken:issue:AB-1'] }));
    assert.deepEqual(
      r.evidence.map((e) => [e.id, e.points]),
      [
        ['broken:issue:AB-2', 10],
        ['broken:issue:AB-3', 10],
      ]
    );
  });

  test('scoring does not mutate the shared evidence between calls', () => {
    const s = page({ brokenRefs: ['AB-1', 'AB-2', 'AB-3'] });
    scorePage(s);
    const again = scorePage(s);
    assert.deepEqual(
      again.evidence.map((e) => e.points),
      [10, 10, 0]
    );
  });
});

test('empty or missing snapshot is green', () => {
  for (const s of [{}, undefined, null]) {
    const r = scorePage(s);
    assert.equal(r.score, 0);
    assert.equal(r.colour, 'green');
  }
});
