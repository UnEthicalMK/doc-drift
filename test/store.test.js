import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, MIGRATIONS, pageTitleTarget } from '../src/backend/store/index.js';

// Fake @forge/sql: records statements and answers SELECTs from a callback.
function fakeSql(answer = () => []) {
  const statements = [];
  return {
    statements,
    prepare(query) {
      const st = { query: query.replace(/\s+/g, ' ').trim(), params: [] };
      return {
        bindParams(...p) {
          st.params = p;
          return this;
        },
        async execute() {
          statements.push(st);
          return { rows: st.query.startsWith('SELECT') ? answer(st) : { affectedRows: 1 } };
        },
      };
    },
  };
}

function fakeRunner() {
  const enqueued = [];
  let runs = 0;
  const runner = {
    enqueued,
    get runs() {
      return runs;
    },
    enqueue(name, ddl) {
      enqueued.push([name, ddl]);
      return runner;
    },
    async run() {
      runs++;
      return enqueued.map(([n]) => n);
    },
  };
  return runner;
}

const RESULT = {
  score: 55,
  colour: 'red',
  label: 'Drifted: 2 reasons',
  blastRadius: 3,
  ignored: false,
  evidence: [
    { id: 'moved:PLAT-1:2026-11-03T10:00:00.000Z', signal: 'work-moved-on', points: 30, message: 'm1', links: [{ kind: 'issue', key: 'PLAT-1' }] },
    { id: 'incident:INC-1', signal: 'incident-cited', points: 25, message: 'm2', links: [] },
  ],
};

describe('schema', () => {
  test('four migrations, no AUTO_INCREMENT, no foreign keys', () => {
    assert.deepEqual(
      MIGRATIONS.map(([n]) => n),
      ['v001_create_pages', 'v002_create_evidence', 'v003_create_confirmations', 'v004_create_links']
    );
    for (const [, ddl] of MIGRATIONS) {
      assert.doesNotMatch(ddl, /AUTO_INCREMENT|FOREIGN KEY/i);
      assert.match(ddl, /^CREATE TABLE IF NOT EXISTS/);
    }
  });

  test('no column for page bodies or emails', () => {
    const all = MIGRATIONS.map(([, d]) => d).join('\n');
    assert.doesNotMatch(all, /body|storage|email/i);
  });

  test('ensureSchema enqueues every migration and runs once per instance', async () => {
    const runner = fakeRunner();
    const store = createStore({ sql: fakeSql(), migrationRunner: runner });
    await store.ensureSchema();
    await store.ensureSchema();
    assert.equal(runner.enqueued.length, 4);
    assert.equal(runner.runs, 1);
  });

  test('a failed migration run is retried on the next call', async () => {
    let fail = true;
    const runner = fakeRunner();
    runner.run = async () => {
      if (fail) {
        fail = false;
        throw new Error('ddl busy');
      }
      return ['ok'];
    };
    const store = createStore({ sql: fakeSql(), migrationRunner: runner });
    await assert.rejects(() => store.ensureSchema(), /ddl busy/);
    assert.deepEqual(await store.ensureSchema(), ['ok']);
  });
});

describe('savePageResult', () => {
  test('upserts the page, replaces evidence and links, all with bound parameters', async () => {
    const sql = fakeSql();
    const store = createStore({ sql, migrationRunner: fakeRunner(), now: () => new Date('2026-11-25T18:00:00Z') });
    await store.savePageResult(
      { id: '3801089', spaceId: '98306', title: 'Drift spike test page', ownerAccountId: '712020:o', lastEditedAt: '2026-11-23T09:12:40.000Z' },
      RESULT,
      { issueKeys: ['PLAT-1'], pages: [{ title: 'Role-specific onboarding request' }, { id: '491537' }] }
    );
    const q = sql.statements.map((s) => s.query.split(' ').slice(0, 3).join(' '));
    assert.deepEqual(q, [
      'INSERT INTO pages',
      'DELETE FROM evidence',
      'INSERT INTO evidence',
      'INSERT INTO evidence',
      'DELETE FROM links',
      'INSERT INTO links',
      'INSERT INTO links',
      'INSERT INTO links',
    ]);
    const pageInsert = sql.statements[0];
    assert.match(pageInsert.query, /ON DUPLICATE KEY UPDATE/);
    assert.deepEqual(pageInsert.params, [
      '3801089', '98306', 'Drift spike test page', '712020:o', '2026-11-23T09:12:40.000Z',
      55, 'red', 'Drifted: 2 reasons', 3, 0, '2026-11-25T18:00:00.000Z',
    ]);
    assert.deepEqual(sql.statements[2].params, [
      '3801089', 'moved:PLAT-1:2026-11-03T10:00:00.000Z', 'work-moved-on', 30, 'm1', '[{"kind":"issue","key":"PLAT-1"}]',
    ]);
    assert.deepEqual(
      sql.statements.slice(5).map((s) => s.params),
      [
        ['3801089', 'issue', 'PLAT-1'],
        ['3801089', 'page', pageTitleTarget('Role-specific onboarding request')],
        ['3801089', 'page', '491537'],
      ]
    );
    // nothing is concatenated into SQL text
    assert.ok(sql.statements.every((s) => !s.query.includes('3801089')));
  });
});

describe('reads', () => {
  test('getPageResult maps rows and parses evidence links', async () => {
    const sql = fakeSql(({ query }) => {
      if (query.startsWith('SELECT * FROM pages')) {
        return [{ page_id: '1', space_id: '9', title: 'T', score: '30', colour: 'red', label: 'Drifted: 1 reason', blast_radius: '2', ignored: 0, scanned_at: 's', last_edited_at: 'e' }];
      }
      return [{ evidence_id: 'moved:A-1:x', signal_name: 'work-moved-on', points: '30', message: 'm', links_json: '[{"kind":"issue","key":"AB-1"}]' }];
    });
    const r = await createStore({ sql, migrationRunner: fakeRunner() }).getPageResult('1');
    assert.deepEqual(r, {
      pageId: '1', spaceId: '9', title: 'T', score: 30, colour: 'red', label: 'Drifted: 1 reason', blastRadius: 2,
      ignored: false, scannedAt: 's', lastEditedAt: 'e',
      evidence: [{ id: 'moved:A-1:x', signal: 'work-moved-on', points: 30, message: 'm', links: [{ kind: 'issue', key: 'AB-1' }] }],
    });
  });

  test('getPageResult returns null for an unscanned page', async () => {
    const r = await createStore({ sql: fakeSql(() => []), migrationRunner: fakeRunner() }).getPageResult('1');
    assert.equal(r, null);
  });

  test('listSpaceResults ranks by score then blast radius and clamps the limit', async () => {
    const sql = fakeSql(() => []);
    await createStore({ sql, migrationRunner: fakeRunner() }).listSpaceResults('9', { limit: 99999 });
    assert.match(sql.statements[0].query, /ORDER BY score DESC, blast_radius DESC, page_id LIMIT 500$/);
    assert.deepEqual(sql.statements[0].params, ['9']);
  });

  test('countInboundLinks matches by id or by title, excluding self-links', async () => {
    const sql = fakeSql(() => [{ n: '2' }]);
    const n = await createStore({ sql, migrationRunner: fakeRunner() }).countInboundLinks('491537', 'Role-specific onboarding request');
    assert.equal(n, 2);
    assert.deepEqual(sql.statements[0].params, ['491537', 'title:role-specific onboarding request', '491537']);
  });
});

describe('confirmations', () => {
  test('addConfirmation stores each evidence id once, getConfirmations reads them', async () => {
    const sql = fakeSql(() => [{ evidence_id: 'incident:INC-1' }]);
    const store = createStore({ sql, migrationRunner: fakeRunner(), now: () => new Date('2026-11-25T00:00:00Z') });
    await store.addConfirmation('1', ['incident:INC-1', 'incident:INC-1'], '712020:o');
    assert.equal(sql.statements.length, 1);
    assert.deepEqual(sql.statements[0].params, ['1', 'incident:INC-1', '712020:o', '2026-11-25T00:00:00.000Z']);
    assert.deepEqual(await store.getConfirmations('1'), ['incident:INC-1']);
  });
});
