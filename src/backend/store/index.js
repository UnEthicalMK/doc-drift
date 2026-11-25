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
];

/** Link targets for pages are stored by id, or by title when only a title is known. */
export const pageTitleTarget = (title) => `title:${String(title).trim().toLowerCase()}`;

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
      const pages = (await run('SELECT * FROM pages WHERE page_id = ?', String(pageId))).rows ?? [];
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
        blastRadius: Number(p.blast_radius),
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

    /** Pages in a space, ranked by score then blast radius. */
    async listSpaceResults(spaceId, { limit = 100 } = {}) {
      await store.ensureSchema();
      const n = Math.max(1, Math.min(500, Number(limit) || 100));
      const rows =
        (await run(
          `SELECT page_id, title, score, colour, label, blast_radius, scanned_at FROM pages
           WHERE space_id = ? ORDER BY score DESC, blast_radius DESC, page_id LIMIT ${n}`,
          String(spaceId)
        )).rows ?? [];
      return rows.map((r) => ({
        pageId: r.page_id,
        title: r.title,
        score: Number(r.score),
        colour: r.colour,
        label: r.label,
        blastRadius: Number(r.blast_radius),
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
