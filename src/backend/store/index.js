// Persistence on Forge SQL (MySQL-compatible, TiDB). No foreign keys, one
// statement per call, avoid AUTO_INCREMENT (per the Forge SQL docs), so every
// table uses natural composite keys.
//
// Privacy: we never store page bodies or anyone's email. Pages keep only ids,
// title, score data and timestamps; people are stored as account ids.
import defaultSql, { migrationRunner as defaultRunner } from '@forge/sql';
import { finaliseEvidence } from '../signals/score.js';

export const MIGRATIONS = [
  [
    'v001_create_pages',
    `CREATE TABLE IF NOT EXISTS pages (
      page_id VARCHAR(64) NOT NULL PRIMARY KEY,
      space_id VARCHAR(64),
      title VARCHAR(512),
      owner_account_id VARCHAR(128),
      last_edited_at VARCHAR(40),
      score INT NOT NULL DEFAULT 0,
      colour VARCHAR(8) NOT NULL DEFAULT 'green',
      label VARCHAR(64),
      blast_radius INT NOT NULL DEFAULT 0,
      ignored TINYINT NOT NULL DEFAULT 0,
      scanned_at VARCHAR(40),
      INDEX idx_pages_space_rank (space_id, score, blast_radius)
    )`,
  ],
  [
    'v002_create_evidence',
    `CREATE TABLE IF NOT EXISTS evidence (
      page_id VARCHAR(64) NOT NULL,
      evidence_id VARCHAR(255) NOT NULL,
      signal_name VARCHAR(40) NOT NULL,
      points INT NOT NULL,
      message VARCHAR(1024),
      links_json TEXT,
      PRIMARY KEY (page_id, evidence_id)
    )`,
  ],
  [
    'v003_create_confirmations',
    `CREATE TABLE IF NOT EXISTS confirmations (
      page_id VARCHAR(64) NOT NULL,
      evidence_id VARCHAR(255) NOT NULL,
      confirmed_by VARCHAR(128),
      confirmed_at VARCHAR(40),
      PRIMARY KEY (page_id, evidence_id)
    )`,
  ],
  [
    'v004_create_links',
    `CREATE TABLE IF NOT EXISTS links (
      page_id VARCHAR(64) NOT NULL,
      target_kind VARCHAR(8) NOT NULL,
      target_id VARCHAR(255) NOT NULL,
      PRIMARY KEY (page_id, target_kind, target_id),
      INDEX idx_links_target (target_kind, target_id)
    )`,
  ],
  // Raw timestamps per evidence item, so the UI can format them in the
  // viewer's locale and time zone.
  ['v005_evidence_data', 'ALTER TABLE evidence ADD COLUMN data_json TEXT'],
  [
    'v006_create_scan_runs',
    `CREATE TABLE IF NOT EXISTS scan_runs (
      run_id VARCHAR(64) NOT NULL PRIMARY KEY,
      kind VARCHAR(16) NOT NULL,
      space_id VARCHAR(64),
      started_at VARCHAR(40) NOT NULL,
      ended_at VARCHAR(40),
      queued INT NOT NULL DEFAULT 0,
      scanned INT NOT NULL DEFAULT 0,
      skipped INT NOT NULL DEFAULT 0,
      unreadable INT NOT NULL DEFAULT 0,
      failed INT NOT NULL DEFAULT 0,
      requeued INT NOT NULL DEFAULT 0,
      INDEX idx_runs_space (space_id, started_at)
    )`,
  ],
  [
    'v007_create_unreadable_spaces',
    `CREATE TABLE IF NOT EXISTS unreadable_spaces (
      space_id VARCHAR(64) NOT NULL PRIMARY KEY,
      space_key VARCHAR(255),
      pages_seen INT NOT NULL DEFAULT 0,
      last_seen_at VARCHAR(40)
    )`,
  ],
  [
    'v008_create_app_state',
    `CREATE TABLE IF NOT EXISTS app_state (
      state_key VARCHAR(64) NOT NULL PRIMARY KEY,
      state_value TEXT
    )`,
  ],
];

const RUN_COUNTERS = ['queued', 'scanned', 'skipped', 'unreadable', 'failed', 'requeued'];

/** Link targets for pages are stored by id, or by title when only a title is known. */
export const pageTitleTarget = (title) => `title:${String(title).trim().toLowerCase()}`;

// Live "Linked from" for pages row p: other pages linking to it by id or by title (as pageTitleTarget
// stores it). Counted when read, so a link added on another page after this page was scanned still counts.
export const LINKED_FROM_SQL = `(SELECT COUNT(DISTINCT l.page_id) FROM links l WHERE l.target_kind = 'page'
  AND (l.target_id = p.page_id OR l.target_id = CONCAT('title:', LOWER(TRIM(p.title)))) AND l.page_id <> p.page_id)`;

const toLinkRows = (pageId, links) => {
  const rows = new Map();
  for (const key of links?.issueKeys ?? []) rows.set(`issue|${key}`, ['issue', key]);
  for (const p of links?.pages ?? []) {
    if (p.id) rows.set(`page|${p.id}`, ['page', String(p.id)]);
    else if (p.title) rows.set(`page|${pageTitleTarget(p.title)}`, ['page', pageTitleTarget(p.title)]);
  }
  return [...rows.values()].map(([kind, id]) => [String(pageId), kind, id]);
};

/**
 * @param {{sql?: any, migrationRunner?: any, now?: () => Date}} [deps]
 */
export function createStore({ sql = defaultSql, migrationRunner = defaultRunner, now = () => new Date() } = {}) {
  const run = (query, ...params) => sql.prepare(query).bindParams(...params).execute();
  let schemaReady = null;

  const store = {
    /** Applies pending migrations once per runtime instance. Safe to call often. */
    ensureSchema() {
      if (!schemaReady) {
        let runner = migrationRunner;
        for (const [name, ddl] of MIGRATIONS) runner = runner.enqueue(name, ddl);
        schemaReady = runner.run().catch((e) => {
          schemaReady = null;
          throw e;
        });
      }
      return schemaReady;
    },

    /**
     * Saves one page's scan result: page row, its evidence and its outgoing links.
     * @param {{id: string, spaceId?: string, title?: string, ownerAccountId?: string, lastEditedAt?: string}} page
     * @param {ReturnType<import('../signals/score.js').scorePage>} result
     * @param {{issueKeys?: string[], pages?: object[]}} links
     */
    async savePageResult(page, result, links) {
      await store.ensureSchema();
      const pageId = String(page.id);
      await run(
        `INSERT INTO pages (page_id, space_id, title, owner_account_id, last_edited_at, score, colour, label, blast_radius, ignored, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE space_id = VALUES(space_id), title = VALUES(title), owner_account_id = VALUES(owner_account_id),
           last_edited_at = VALUES(last_edited_at), score = VALUES(score), colour = VALUES(colour), label = VALUES(label),
           blast_radius = VALUES(blast_radius), ignored = VALUES(ignored), scanned_at = VALUES(scanned_at)`,
        pageId,
        page.spaceId ?? null,
        page.title ? String(page.title).slice(0, 512) : null,
        page.ownerAccountId ?? null,
        page.lastEditedAt ?? null,
        result.score,
        result.colour,
        result.label,
        result.blastRadius ?? 0,
        result.ignored ? 1 : 0,
        now().toISOString()
      );
      // Store every evidence item with its base points, confirmed ones too, so
      // "Still accurate" and "Undo" can rescore without a rescan.
      await run('DELETE FROM evidence WHERE page_id = ?', pageId);
      const allEvidence = result.allEvidence ?? [...(result.evidence ?? []), ...(result.suppressed ?? [])];
      for (const e of allEvidence) {
        await run(
          'INSERT INTO evidence (page_id, evidence_id, signal_name, points, message, links_json, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          pageId,
          e.id,
          e.signal,
          e.points,
          String(e.message).slice(0, 1024),
          JSON.stringify(e.links ?? []),
          JSON.stringify(e.data ?? {})
        );
      }
      await run('DELETE FROM links WHERE page_id = ?', pageId);
      for (const row of toLinkRows(pageId, links)) {
        await run('INSERT INTO links (page_id, target_kind, target_id) VALUES (?, ?, ?)', ...row);
      }
    },

    /** All stored evidence for a page, with base points (before confirmations). */
    async getStoredEvidence(pageId) {
      await store.ensureSchema();
      const ev = (await run('SELECT * FROM evidence WHERE page_id = ? ORDER BY points DESC, evidence_id', String(pageId))).rows ?? [];
      return ev.map((e) => ({
        id: e.evidence_id,
        signal: e.signal_name,
        points: Number(e.points),
        message: e.message,
        links: safeJson(e.links_json, []),
        data: safeJson(e.data_json, {}),
      }));
    },

    /**
     * Stored result for one page, or null if never scanned. Evidence is split
     * into active and suppressed ("Still accurate") items; suppressed items
     * carry who confirmed them (account id only) and when.
     */
    async getPageResult(pageId) {
      await store.ensureSchema();
      const pages = (await run(`SELECT p.*, ${LINKED_FROM_SQL} AS linked_from FROM pages p WHERE p.page_id = ?`, String(pageId))).rows ?? [];
      if (pages.length === 0) return null;
      const p = pages[0];
      const [all, confirmations] = await Promise.all([store.getStoredEvidence(pageId), store.getConfirmationDetails(pageId)]);
      const byId = new Map(confirmations.map((c) => [c.evidenceId, c]));
      const final = finaliseEvidence(all, [...byId.keys()]);
      return {
        pageId: p.page_id,
        spaceId: p.space_id,
        title: p.title,
        score: Number(p.score),
        colour: p.colour,
        label: p.label,
        blastRadius: Number(p.linked_from ?? p.blast_radius ?? 0),
        ignored: Boolean(Number(p.ignored)),
        scannedAt: p.scanned_at,
        lastEditedAt: p.last_edited_at,
        evidence: final.evidence,
        suppressed: final.suppressed.map((e) => ({
          ...e,
          confirmedBy: byId.get(e.id)?.accountId ?? null,
          confirmedAt: byId.get(e.id)?.confirmedAt ?? null,
        })),
      };
    },

    /** Updates only the badge fields of a page after a rescore. */
    async updatePageScore(pageId, { score, colour, label }) {
      await store.ensureSchema();
      await run('UPDATE pages SET score = ?, colour = ?, label = ? WHERE page_id = ?', score, colour, label, String(pageId));
    },

    /** Pages in a space, ranked by score then blast radius (live "Linked from" count). */
    async listSpaceResults(spaceId, { limit = 100 } = {}) {
      await store.ensureSchema();
      const n = Math.max(1, Math.min(500, Number(limit) || 100));
      const rows =
        (await run(
          `SELECT p.page_id, p.title, p.score, p.colour, p.label, ${LINKED_FROM_SQL} AS linked_from, p.scanned_at FROM pages p
           WHERE p.space_id = ? ORDER BY p.score DESC, linked_from DESC, p.page_id LIMIT ${n}`,
          String(spaceId)
        )).rows ?? [];
      return rows.map((r) => ({
        pageId: r.page_id,
        title: r.title,
        score: Number(r.score),
        colour: r.colour,
        label: r.label,
        blastRadius: Number(r.linked_from ?? 0),
        scannedAt: r.scanned_at,
      }));
    },

    /** Stores "Still accurate" confirmations for exact evidence items. */
    async addConfirmation(pageId, evidenceIds, accountId) {
      await store.ensureSchema();
      const at = now().toISOString();
      for (const id of new Set(evidenceIds ?? [])) {
        await run(
          `INSERT INTO confirmations (page_id, evidence_id, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE confirmed_by = VALUES(confirmed_by), confirmed_at = VALUES(confirmed_at)`,
          String(pageId),
          id,
          accountId ?? null,
          at
        );
      }
    },

    async getConfirmations(pageId) {
      return (await store.getConfirmationDetails(pageId)).map((c) => c.evidenceId);
    },

    /** Confirmations with who (account id) and when. */
    async getConfirmationDetails(pageId) {
      await store.ensureSchema();
      const rows =
        (await run('SELECT evidence_id, confirmed_by, confirmed_at FROM confirmations WHERE page_id = ?', String(pageId))).rows ?? [];
      return rows.map((r) => ({ evidenceId: r.evidence_id, accountId: r.confirmed_by, confirmedAt: r.confirmed_at }));
    },

    /** Undo of "Still accurate" for one evidence item. */
    async removeConfirmation(pageId, evidenceId) {
      await store.ensureSchema();
      await run('DELETE FROM confirmations WHERE page_id = ? AND evidence_id = ?', String(pageId), String(evidenceId));
    },

    // ---- automatic scanning ----

    /** Pages whose stored links mention the issue key. */
    async pagesLinkingIssue(issueKey) {
      await store.ensureSchema();
      const rows =
        (await run(`SELECT DISTINCT page_id FROM links WHERE target_kind = 'issue' AND target_id = ? LIMIT 1000`, String(issueKey).toUpperCase()))
          .rows ?? [];
      return rows.map((r) => String(r.page_id));
    },

    /** Issue keys mentioned by any stored page (bounded). */
    async trackedIssueKeys({ limit = 2000 } = {}) {
      await store.ensureSchema();
      const n = Math.max(1, Math.min(5000, Number(limit) || 2000));
      const rows = (await run(`SELECT DISTINCT target_id FROM links WHERE target_kind = 'issue' ORDER BY target_id LIMIT ${n}`)).rows ?? [];
      return rows.map((r) => r.target_id);
    },

    /** Which of these page ids have been scanned before. */
    async knownPageIds(pageIds) {
      await store.ensureSchema();
      const ids = [...new Set((pageIds ?? []).map(String))];
      const known = new Set();
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const rows = (await run(`SELECT page_id FROM pages WHERE page_id IN (${chunk.map(() => '?').join(', ')})`, ...chunk)).rows ?? [];
        for (const r of rows) known.add(String(r.page_id));
      }
      return known;
    },

    /** Scanned pages with the edit time we saw, for the nightly version check (bounded). */
    async scannedPages({ limit = 1000 } = {}) {
      await store.ensureSchema();
      const n = Math.max(1, Math.min(5000, Number(limit) || 1000));
      const rows = (await run(`SELECT page_id, space_id, last_edited_at FROM pages ORDER BY scanned_at LIMIT ${n}`)).rows ?? [];
      return rows.map((r) => ({ pageId: String(r.page_id), spaceId: r.space_id, lastEditedAt: r.last_edited_at }));
    },

    /** Records that the app (no user) could not read a page in this space. No page content is stored. */
    async recordUnreadable(spaceId, spaceKey) {
      await store.ensureSchema();
      await run(
        `INSERT INTO unreadable_spaces (space_id, space_key, pages_seen, last_seen_at) VALUES (?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE pages_seen = pages_seen + 1, space_key = COALESCE(VALUES(space_key), space_key), last_seen_at = VALUES(last_seen_at)`,
        String(spaceId),
        spaceKey ?? null,
        now().toISOString()
      );
    },

    async listUnreadableSpaces() {
      await store.ensureSchema();
      const rows = (await run('SELECT space_id, space_key, pages_seen, last_seen_at FROM unreadable_spaces ORDER BY space_id')).rows ?? [];
      return rows.map((r) => ({ spaceId: r.space_id, spaceKey: r.space_key, pagesSeen: Number(r.pages_seen), lastSeenAt: r.last_seen_at }));
    },

    async startRun({ runId, kind, spaceId = null }) {
      await store.ensureSchema();
      await run('INSERT INTO scan_runs (run_id, kind, space_id, started_at) VALUES (?, ?, ?, ?)', runId, kind, spaceId, now().toISOString());
    },

    /** Adds to a run's counters and stamps ended_at (the latest batch finish). */
    async addRunCounts(runId, counts) {
      if (!runId) return;
      await store.ensureSchema();
      const cols = RUN_COUNTERS.filter((c) => Number(counts?.[c]) > 0);
      const sets = [...cols.map((c) => `${c} = ${c} + ?`), 'ended_at = ?'];
      await run(`UPDATE scan_runs SET ${sets.join(', ')} WHERE run_id = ?`, ...cols.map((c) => Number(counts[c])), now().toISOString(), runId);
    },

    async latestRun({ spaceId = null, kind = null } = {}) {
      await store.ensureSchema();
      const where = [];
      const params = [];
      if (spaceId) {
        where.push('space_id = ?');
        params.push(String(spaceId));
      }
      if (kind) {
        where.push('kind = ?');
        params.push(kind);
      }
      const rows =
        (await run(`SELECT * FROM scan_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT 1`, ...params))
          .rows ?? [];
      const r = rows[0];
      if (!r) return null;
      const out = { runId: r.run_id, kind: r.kind, spaceId: r.space_id, startedAt: r.started_at, endedAt: r.ended_at };
      for (const c of RUN_COUNTERS) out[c] = Number(r[c] ?? 0);
      return out;
    },

    async getState(key) {
      await store.ensureSchema();
      const rows = (await run('SELECT state_value FROM app_state WHERE state_key = ?', key)).rows ?? [];
      return rows.length ? safeJson(rows[0].state_value, null) : null;
    },

    async setState(key, value) {
      await store.ensureSchema();
      await run(
        'INSERT INTO app_state (state_key, state_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)',
        key,
        JSON.stringify(value)
      );
    },

    /** Forgets everything stored for these pages (used by "Remove demo data"). */
    async deletePageResults(pageIds) {
      await store.ensureSchema();
      for (const id of new Set((pageIds ?? []).map(String))) {
        for (const table of ['pages', 'evidence', 'confirmations', 'links']) {
          await run(`DELETE FROM ${table} WHERE page_id = ?`, id);
        }
      }
    },

    /** Page ids this page links to, and page ids that link to it, from our own links table (ids only). */
    async linkedPageIds(pageId, { limit = 50 } = {}) {
      await store.ensureSchema();
      const id = String(pageId);
      const n = Math.max(1, Math.min(200, Number(limit) || 50));
      const out = (await run(`SELECT target_id FROM links WHERE page_id = ? AND target_kind = 'page' LIMIT ${n}`, id)).rows ?? [];
      const inb = (await run(`SELECT DISTINCT page_id FROM links WHERE target_kind = 'page' AND target_id = ? AND page_id <> ? LIMIT ${n}`, id, id)).rows ?? [];
      const numeric = (v) => /^\d+$/.test(String(v));
      return {
        outbound: out.map((r) => String(r.target_id)).filter(numeric).filter((t) => t !== id),
        inbound: inb.map((r) => String(r.page_id)),
      };
    },

    /** Stored owner account id of a page (null if unknown). */
    async pageOwnerId(pageId) {
      await store.ensureSchema();
      const rows = (await run('SELECT owner_account_id FROM pages WHERE page_id = ?', String(pageId))).rows ?? [];
      return rows[0]?.owner_account_id ?? null;
    },

    /** Number of other pages linking to this one (by id or by title). */
    async countInboundLinks(pageId, title) {
      await store.ensureSchema();
      const targets = [String(pageId)];
      if (title) targets.push(pageTitleTarget(title));
      const rows =
        (await run(
          `SELECT COUNT(DISTINCT page_id) AS n FROM links WHERE target_kind = 'page' AND target_id IN (${targets.map(() => '?').join(', ')}) AND page_id <> ?`,
          ...targets,
          String(pageId)
        )).rows ?? [];
      return Number(rows[0]?.n ?? 0);
    },
  };
  return store;
}

function safeJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}
