// "Load demo data" / "Remove demo data" (site admins only).
//
// Builds a "Doc Drift demo" space where every signal that can be shown shows
// up live, so a judge sees drift within a minute on an empty site:
//   - "Payments rollback runbook"   mentions issue A; A is moved to Done AFTER the page is published -> Work moved on (30, red)
//   - "On-call escalation guide"    an incident created AFTER the page links to it                -> Incident cited it (25, amber)
//   - "Checkout integration notes"  mentions issue C, which is then deleted, and links to a page
//                                   title that does not exist                                     -> Broken references (10 + 10, amber)
//   - "Team onboarding checklist"   nothing linked                                                -> green (contrast)
// "Owner gone" can't be faked (it needs a deactivated account), so it is skipped.
//
// Every write runs as the clicking admin. Each created thing is recorded in
// app_state as soon as it exists, so a second click never duplicates and a
// failed run resumes where it stopped. "Remove" deletes only recorded ids.
import { enqueuePages } from './scan/auto.js';
import { appIdFromRemoteLinks, knownAppIds, rememberAppId } from './scan/signals.js';

export const DEMO_SPACE_KEY = 'DOCDRIFT';
export const DEMO_SPACE_NAME = 'Doc Drift demo';
const STATE_KEY = 'demo_data';
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;
const INCIDENT_RE = /^(\[system\]\s*)?([a-z]+\s+)?incident$/i;
const PLAIN_TYPES = ['Task', 'Story', 'Bug'];

const jiraMacro = (key) =>
  `<ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="key">${key}</ac:parameter></ac:structured-macro>`;
const p = (html) => `<p>${html}</p>`;

export const DEMO_PAGES = {
  runbook: 'Payments rollback runbook',
  escalation: 'On-call escalation guide',
  checkout: 'Checkout integration notes',
  onboarding: 'Team onboarding checklist',
};
export const DEAD_TITLE = 'Checkout architecture (retired)';

async function adminGuard(context, deps) {
  if (!context?.accountId) return { status: 'error', code: 'no-user', message: 'Sign in to Confluence to do this.' };
  if (!(await deps.confluence.isSiteAdmin())) {
    return { status: 'error', code: 'not-allowed', message: 'Only Confluence site admins can load or remove demo data.' };
  }
  return null;
}

function pickType(types, preferIncident) {
  if (preferIncident) {
    const inc = types.find((t) => INCIDENT_RE.test(String(t.name).trim()) && !/request|review/i.test(t.name));
    if (inc) return { type: inc, isIncident: true };
  }
  for (const name of PLAIN_TYPES) {
    const t = types.find((x) => x.name === name);
    if (t) return { type: t, isIncident: false };
  }
  return types[0] ? { type: types[0], isIncident: false } : null;
}

/** Current demo state for the settings page (ids only). */
export async function getDemoState(deps) {
  return (await deps.store.getState(STATE_KEY)) ?? null;
}

/**
 * Loads (or finishes loading) the demo data.
 * payload: { projectKey: 'PLAT', incidentProjectKey?: 'ITS' }
 */
export async function loadDemo({ context, payload }, deps) {
  const denied = await adminGuard(context, deps);
  if (denied) return denied;
  const { confluence, jira, store } = deps;

  let state = (await store.getState(STATE_KEY)) ?? { status: 'new', created: {}, notes: [] };
  if (state.status === 'loaded') return { status: 'already-loaded', state };

  const projectKey = String(payload?.projectKey ?? state.projectKey ?? '').toUpperCase();
  const incidentProjectKey = String(payload?.incidentProjectKey ?? state.incidentProjectKey ?? projectKey).toUpperCase();
  if (!PROJECT_KEY_RE.test(projectKey) || !PROJECT_KEY_RE.test(incidentProjectKey)) {
    return { status: 'error', code: 'bad-project', message: 'Pick a Jira project for the demo issues.' };
  }
  state = { ...state, status: 'partial', projectKey, incidentProjectKey };
  const c = state.created;
  const save = () => store.setState(STATE_KEY, state);
  await save();

  // 1. Space (ours, or stop: never touch a space we did not create).
  if (!c.space) {
    const existing = await confluence.getSpaceByKey(DEMO_SPACE_KEY);
    if (existing) {
      return { status: 'error', code: 'space-exists', message: `A space with key ${DEMO_SPACE_KEY} already exists and was not created by Doc Drift.` };
    }
    c.space = await confluence.createSpace({
      name: DEMO_SPACE_NAME,
      key: DEMO_SPACE_KEY,
      description: 'Sample pages and issues created by Doc Drift to show documentation drift. Remove it from Doc Drift settings.',
    });
    await save();
  }

  // 2. Issues the pages will mention (created BEFORE the pages).
  const types = await jira.projectIssueTypes(projectKey);
  const plain = pickType(types, false);
  if (!plain) return { status: 'error', code: 'no-issue-type', message: `No issue type can be created in ${projectKey}.` };
  if (!c.issueA) {
    c.issueA = await jira.createIssue({ projectKey, issueTypeId: plain.type.id, summary: 'Remove the legacy payments feature flag', text: 'Doc Drift demo issue.' });
    await save();
  }
  if (!c.issueC) {
    c.issueC = await jira.createIssue({ projectKey, issueTypeId: plain.type.id, summary: 'Old checkout API v1 (will be deleted)', text: 'Doc Drift demo issue; deleted on purpose to show a broken reference.' });
    await save();
  }

  // 3. Pages.
  const pageSpecs = {
    runbook: p(`If a payment deploy fails, turn off the legacy feature flag first. Tracking issue: ${jiraMacro(c.issueA.key)}`),
    escalation: p('Page the on-call engineer, then the payments lead. Escalate to the incident manager after 30 minutes.'),
    checkout:
      p(`Integration uses the v1 checkout API: ${jiraMacro(c.issueC.key)}`) +
      p(`Background: <ac:link><ri:page ri:content-title="${DEAD_TITLE}" /><ac:link-body>${DEAD_TITLE}</ac:link-body></ac:link>`) +
      // A working link to the runbook, so the dialog's "Linked pages that may also be affected" has
      // something to show. Only this page links: editing the runbook or escalation guide would reset
      // their time-based badges, and broken references here don't depend on edit times.
      p(`Rollback steps: <ac:link><ri:page ri:content-title="${DEMO_PAGES.runbook}" /><ac:link-body>${DEMO_PAGES.runbook}</ac:link-body></ac:link>`),
    onboarding: p('Welcome! Read the team handbook, set up your laptop, and join the stand-up.'),
  };
  c.pages = c.pages ?? {};
  for (const [slot, storage] of Object.entries(pageSpecs)) {
    if (c.pages[slot]) continue;
    c.pages[slot] = await confluence.createPage({ spaceId: c.space.id, parentId: c.space.homepageId, title: DEMO_PAGES[slot], storage });
    await save();
  }

  // 4. Changes AFTER the pages were published, so the signals fire.
  if (!c.issueADone) {
    await jira.transitionToDone(c.issueA.key);
    c.issueADone = true;
    await save();
  }
  if (!c.incident) {
    const incTypes = await jira.projectIssueTypes(incidentProjectKey);
    const inc = pickType(incTypes, true);
    if (!inc) return { status: 'error', code: 'no-issue-type', message: `No issue type can be created in ${incidentProjectKey}.` };
    if (!inc.isIncident) {
      state.notes.push(
        `${incidentProjectKey} has no incident issue type, so the demo "incident" was created as "${inc.type.name}". ` +
          'Doc Drift only counts real incident types, so "Incident cited it" will not show. Pick a Jira Service Management project for incidents.'
      );
    }
    const page = c.pages.escalation;
    c.incident = await jira.createIssue({
      projectKey: incidentProjectKey,
      issueTypeId: inc.type.id,
      summary: 'Payments outage: rollback took 40 minutes',
      text: `Doc Drift demo incident. Runbook used: ${page.url ?? `page ${page.id}`}`,
    });
    c.incident.isIncident = inc.isIncident;
    await save();
  }
  if (!c.incidentLinked) {
    // Confluence's app-link id: from a verified link if known, else from the link
    // Confluence just added to issue A for the runbook's Jira macro (best effort).
    let appIds = await knownAppIds(store);
    if (!appIds.length) {
      try {
        const id = appIdFromRemoteLinks(await jira.getRemoteLinks(c.issueA.key), [c.pages.runbook.id]);
        if (id) appIds = await rememberAppId(store, id);
      } catch {
        // fine: the URL-only link below still works
      }
    }
    const appId = appIds[0] ?? null;
    const page = c.pages.escalation;
    await jira.createRemoteLink(c.incident.key, {
      globalId: appId ? `appId=${appId}&pageId=${page.id}` : null,
      url: page.url ?? '',
      title: page.title,
    });
    if (!appId) state.notes.push("Confluence's link id was not known yet, so the incident links to the page by URL (it is still found through the description).");
    c.incidentLinked = true;
    await save();
  }
  if (!c.issueCDeleted) {
    await jira.deleteIssue(c.issueC.key);
    c.issueCDeleted = true;
    await save();
  }

  state.status = 'loaded';
  await save();

  // 5. Scan the demo pages (background queue; the app gets the default Admin
  //    role in spaces created after install when it holds write scopes).
  if (deps.queue) {
    await enqueuePages(
      Object.values(c.pages).map((pg) => ({ id: pg.id, spaceId: c.space.id, spaceKey: c.space.key })),
      { queue: deps.queue, reason: 'demo-load' }
    );
  }
  return { status: 'loaded', state };
}

/** Deletes only what loadDemo recorded, then forgets it. */
export async function removeDemo({ context }, deps) {
  const denied = await adminGuard(context, deps);
  if (denied) return denied;
  const { confluence, jira, store } = deps;
  const state = await store.getState(STATE_KEY);
  if (!state) return { status: 'nothing-to-remove' };
  const c = state.created ?? {};
  const removed = { issues: [], pages: [], space: null };

  for (const issue of [c.incident, c.issueA, c.issueCDeleted ? null : c.issueC].filter(Boolean)) {
    await jira.deleteIssue(issue.key);
    removed.issues.push(issue.key);
  }
  const pageIds = Object.values(c.pages ?? {}).map((pg) => pg.id);
  for (const id of pageIds) {
    await confluence.deletePage(id);
    removed.pages.push(id);
  }
  if (store.deletePageResults) await store.deletePageResults(pageIds);
  if (c.space) {
    await confluence.deleteSpace(c.space.key);
    removed.space = c.space.key;
  }
  await store.setState(STATE_KEY, null);
  return { status: 'removed', removed };
}
