// Drift scoring: turns a page snapshot into a score, a badge colour and a list
// of evidence. Pure functions only: no Forge calls, no clock reads.
//
// Rules (from the Doc Drift spec):
//   Work moved on      An issue the page mentions changed status category after
//                      the page's last edit: 30 if now Done, 15 otherwise.
//   Incident cited it  An incident linking the page was raised after the page's
//                      last edit: 25 per incident.
//   Owner gone         Owner deactivated, or no longer in a team linked to the
//                      space (ownerInSpaceTeam === false; null means unknown and
//                      scores nothing): 20.
//   Broken references  The page links to an issue or page that no longer
//                      exists: 10 each, at most 20 in total.
// The total is capped at 100. Blast radius (inbound links) ranks pages but is
// never scored. A page labelled "drift-ignore" is green with no evidence.
//
// Evidence ids are stable so a "Still accurate" confirmation suppresses exactly
// those items; any new evidence (a new id) counts again.

export const DEFAULT_POINTS = Object.freeze({
  workMovedDone: 30,
  workMovedOther: 15,
  incidentCited: 25,
  ownerGone: 20,
  brokenRef: 10,
  brokenRefMax: 20,
  cap: 100,
  redFrom: 30,
});

export const IGNORE_LABEL = 'drift-ignore';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Parses an ISO-8601 timestamp, including Jira's offset form without a colon
 * ("2026-11-22T15:49:32.844-0500"). Returns epoch milliseconds or NaN.
 * @param {string|Date|number|null|undefined} value
 */
export function parseTimestamp(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || value.trim() === '') return NaN;
  const s = value.trim().replace(/([+-])(\d{2})(\d{2})$/, '$1$2:$3');
  // Require a full date and time with an explicit zone, so we never silently
  // interpret a zoneless string in the server's local time.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(s)) return NaN;
  return Date.parse(s);
}

const toIso = (ms) => new Date(ms).toISOString();

/** "3 Nov 2026" in UTC. */
export function formatDay(ms) {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const isDone = (statusCategory) => {
  if (!statusCategory) return false;
  const v = String(typeof statusCategory === 'object' ? statusCategory.key ?? statusCategory.name : statusCategory)
    .trim()
    .toLowerCase();
  return v === 'done';
};

const statusLabel = (statusCategory) => {
  if (isDone(statusCategory)) return 'Done';
  const v = typeof statusCategory === 'object' && statusCategory ? statusCategory.name ?? statusCategory.key : statusCategory;
  if (!v) return 'a new status';
  const s = String(v).toLowerCase();
  if (s === 'new' || s === 'to do') return 'To Do';
  if (s === 'indeterminate' || s === 'in progress') return 'In Progress';
  return String(v);
};

const refKey = (ref) => {
  if (typeof ref === 'string') return { kind: /^[A-Z][A-Z0-9_]+-\d+$/.test(ref) ? 'issue' : 'page', id: ref };
  if (ref && typeof ref === 'object') {
    const id = ref.key ?? ref.id ?? ref.pageId ?? ref.title;
    if (id == null) return null;
    return { kind: ref.kind ?? (ref.key ? 'issue' : 'page'), id: String(id), title: ref.title };
  }
  return null;
};

/**
 * Builds every evidence item for a snapshot, before confirmations and caps.
 * @returns {{id: string, signal: string, points: number, message: string, links: object[]}[]}
 */
export function collectEvidence(snapshot, points = DEFAULT_POINTS) {
  const evidence = [];
  const editedMs = parseTimestamp(snapshot?.lastEditedAt);
  const editedKnown = Number.isFinite(editedMs);
  const editedText = editedKnown ? formatDay(editedMs) : null;

  // Work moved on
  const broken = new Map();
  for (const issue of snapshot?.mentionedIssues ?? []) {
    if (!issue?.key) continue;
    if (issue.exists === false) {
      broken.set(`issue:${issue.key}`, { kind: 'issue', id: issue.key });
      continue;
    }
    const changedMs = parseTimestamp(issue.statusCategoryChangedAt);
    if (!editedKnown || !Number.isFinite(changedMs) || changedMs <= editedMs) continue;
    const done = isDone(issue.statusCategory);
    const status = statusLabel(issue.statusCategory);
    evidence.push({
      id: `moved:${issue.key}:${toIso(changedMs)}`,
      signal: 'work-moved-on',
      points: done ? points.workMovedDone : points.workMovedOther,
      message: `${issue.key} moved to ${status} on ${formatDay(changedMs)}. This page was last edited ${editedText}.`,
      links: [{ kind: 'issue', key: issue.key }],
      data: { key: issue.key, status, changedAt: toIso(changedMs), lastEditedAt: toIso(editedMs) },
    });
  }

  // Incident cited it
  const seenIncidents = new Set();
  for (const inc of snapshot?.incidentLinks ?? []) {
    if (!inc?.key || seenIncidents.has(inc.key)) continue;
    const createdMs = parseTimestamp(inc.createdAt);
    if (!editedKnown || !Number.isFinite(createdMs) || createdMs <= editedMs) continue;
    seenIncidents.add(inc.key);
    evidence.push({
      id: `incident:${inc.key}`,
      signal: 'incident-cited',
      points: points.incidentCited,
      message: `${inc.key} linked this page on ${formatDay(createdMs)}. No edits since.`,
      links: [{ kind: 'issue', key: inc.key }],
      data: { key: inc.key, createdAt: toIso(createdMs), lastEditedAt: toIso(editedMs) },
    });
  }

  // Owner gone
  if (snapshot?.ownerAccountId) {
    const owner = snapshot.ownerAccountId;
    if (snapshot.ownerActive === false) {
      evidence.push({
        id: `owner:${owner}:deactivated`,
        signal: 'owner-gone',
        points: points.ownerGone,
        message: 'The page owner\'s account is deactivated.',
        links: [{ kind: 'user', accountId: owner }],
      });
    } else if (snapshot.ownerInSpaceTeam === false) {
      evidence.push({
        id: `owner:${owner}:left-team`,
        signal: 'owner-gone',
        points: points.ownerGone,
        message: 'The page owner is no longer in a team linked to this space.',
        links: [{ kind: 'user', accountId: owner }],
      });
    }
  }

  // Broken references (10 each, capped later)
  for (const ref of snapshot?.brokenRefs ?? []) {
    const r = refKey(ref);
    if (r) broken.set(`${r.kind}:${r.id}`, r);
  }
  for (const [key, r] of broken) {
    const name = r.kind === 'issue' ? r.id : r.title ? `"${r.title}"` : `page ${r.id}`;
    evidence.push({
      id: `broken:${key}`,
      signal: 'broken-reference',
      points: points.brokenRef,
      message: `Links to ${name}, which no longer exists.`,
      links: [r.kind === 'issue' ? { kind: 'issue', key: r.id } : { kind: 'page', id: r.id }],
    });
  }

  return evidence;
}

/** Badge colour for a score. */
export function colourFor(score, points = DEFAULT_POINTS) {
  if (score <= 0) return 'green';
  return score >= points.redFrom ? 'red' : 'amber';
}

/** Badge text, as in the spec: "No drift found", "Check: 1 reason", "Drifted: 2 reasons". */
export function badgeLabel(colour, reasons) {
  if (colour === 'green') return 'No drift found';
  const n = `${reasons} reason${reasons === 1 ? '' : 's'}`;
  return colour === 'red' ? `Drifted: ${n}` : `Check: ${n}`;
}

/**
 * Scores a page snapshot.
 * @param {object} snapshot see README / spec for fields
 * @param {{points?: Partial<typeof DEFAULT_POINTS>}} [options]
 * @returns {{pageId: any, score: number, colour: 'green'|'amber'|'red', label: string,
 *   evidence: object[], suppressed: object[], blastRadius: number, ignored: boolean}}
 */
export function scorePage(snapshot, options = {}) {
  const points = { ...DEFAULT_POINTS, ...(options.points || {}) };
  const blastRadius = Number.isFinite(snapshot?.inboundLinkCount) ? snapshot.inboundLinkCount : 0;
  const base = { pageId: snapshot?.pageId, blastRadius };

  const labels = (snapshot?.labels ?? []).map((l) => String(typeof l === 'object' ? l?.name : l).toLowerCase());
  if (labels.includes(IGNORE_LABEL)) {
    return { ...base, score: 0, colour: 'green', label: badgeLabel('green', 0), evidence: [], suppressed: [], allEvidence: [], ignored: true };
  }

  const all = collectEvidence(snapshot, points);
  const final = finaliseEvidence(all, snapshot?.confirmations ?? [], points);
  return { ...base, ...final, allEvidence: all, ignored: false };
}

/**
 * Turns raw evidence (base points) plus confirmations into the badge result.
 * Used by scorePage and to rescore stored evidence after a "Still accurate"
 * click without a full rescan. Never mutates its input.
 * @param {object[]} all evidence with base points
 * @param {string[]} confirmations confirmed evidence ids
 */
export function finaliseEvidence(all, confirmations = [], options = {}) {
  const points = { ...DEFAULT_POINTS, ...(options.points ?? options) };
  const confirmed = new Set(confirmations);
  const active = [];
  const suppressed = [];
  // Broken references share one budget; extra items stay listed with 0 points.
  let brokenBudget = points.brokenRefMax;
  for (const e of all ?? []) {
    const copy = { ...e };
    if (confirmed.has(copy.id)) {
      suppressed.push(copy);
      continue;
    }
    if (copy.signal === 'broken-reference') {
      copy.points = Math.max(0, Math.min(copy.points, brokenBudget));
      brokenBudget -= copy.points;
    }
    active.push(copy);
  }
  const raw = active.reduce((sum, e) => sum + e.points, 0);
  const score = Math.min(points.cap, raw);
  const colour = colourFor(score, points);
  return { score, colour, label: badgeLabel(colour, active.length), evidence: active, suppressed };
}
