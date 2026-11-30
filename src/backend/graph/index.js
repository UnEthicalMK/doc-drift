// Teamwork Graph curated queries, called as the viewing user
// (api.asUser().requestTeamworkGraph). Curated queries are typed GraphQL fields
// maintained by Atlassian; new apps can't send raw Cypher.
// https://developer.atlassian.com/platform/teamwork-graph/curated-queries/
//
// Used here:
//   confluencePageOwners, confluencePageCreator, confluencePageContributors (-> AtlassianUser)
//   confluencePageLinkedConfluencePages (-> ConfluencePage)
//   atlassianUserInTeams (-> AtlassianTeam)
//
// Every result is permission-filtered for the user. Missing scopes or data give
// empty connections, not errors, so "nothing" is a normal answer. Only account
// ids, page ids and team display names are requested; never names or emails.

const MAX = 25; // curated queries cap `first` at 25

export const pageAri = (cloudId, pageId) => `ari:cloud:confluence:${cloudId}:page/${pageId}`;
export const userAri = (accountId) => `ari:cloud:identity::user/${accountId}`;

const SAFE_CLOUD = /^[0-9a-f-]{8,64}$/i;
const SAFE_ID = /^\d+$/;
const SAFE_ACCOUNT = /^[A-Za-z0-9:_-]{6,128}$/;

const PAGE_PEOPLE = `query docDrift_pagePeople($id: ID!) {
  owners: confluencePageOwners(id: $id, first: ${MAX}) { edges { node { __typename ... on AtlassianUser { accountId } } } }
  creator: confluencePageCreator(id: $id, first: 1) { edges { node { __typename ... on AtlassianUser { accountId } } } }
  contributors: confluencePageContributors(id: $id, first: ${MAX}) { edges { node { __typename ... on AtlassianUser { accountId } } } }
}`;

const LINKED_PAGES = `query docDrift_linkedPages($id: ID!) {
  linked: confluencePageLinkedConfluencePages(id: $id, first: ${MAX}) { edges { node { __typename ... on ConfluencePage { pageId } } } }
}`;

const USER_TEAMS = `query docDrift_userTeams($userId: ID!) {
  teams: atlassianUserInTeams(userId: $userId, first: 5) { edges { node { __typename ... on AtlassianTeam { id displayName } } } }
}`;

const nodes = (data, key) => (data?.[key]?.edges ?? []).map((e) => e?.node).filter(Boolean);

/**
 * @param {{requestGraph: (query: string, variables: object) => Promise<{data?: object, errors?: object[]}>}} deps
 */
export function createGraphClient({ requestGraph }) {
  const run = async (query, variables) => {
    const r = (await requestGraph(query, variables)) ?? {};
    return { data: r.data ?? null, errors: Array.isArray(r.errors) ? r.errors : [] };
  };

  return {
    /** Owners, creator and contributors of a page, as account ids (contributors exclude owners). */
    async pagePeople(cloudId, pageId) {
      if (!SAFE_CLOUD.test(String(cloudId)) || !SAFE_ID.test(String(pageId))) return { owners: [], creator: null, contributors: [], errors: 0 };
      const { data, errors } = await run(PAGE_PEOPLE, { id: pageAri(cloudId, pageId) });
      const ids = (key) => nodes(data, key).map((n) => n.accountId).filter((a) => SAFE_ACCOUNT.test(String(a ?? '')));
      const owners = [...new Set(ids('owners'))];
      const creator = ids('creator')[0] ?? null;
      const contributors = [...new Set(ids('contributors'))].filter((a) => !owners.includes(a));
      return { owners, creator, contributors, errors: errors.length };
    },

    /** Page ids this page links to, per Teamwork Graph. */
    async linkedPageIds(cloudId, pageId) {
      if (!SAFE_CLOUD.test(String(cloudId)) || !SAFE_ID.test(String(pageId))) return { ids: [], errors: 0 };
      const { data, errors } = await run(LINKED_PAGES, { id: pageAri(cloudId, pageId) });
      const ids = nodes(data, 'linked').map((n) => String(n.pageId ?? '')).filter((id) => SAFE_ID.test(id) && id !== String(pageId));
      return { ids: [...new Set(ids)], errors: errors.length };
    },

    /** Display names of the teams a user is in (team names only; nothing about the user). */
    async userTeams(accountId) {
      if (!SAFE_ACCOUNT.test(String(accountId ?? ''))) return [];
      const { data } = await run(USER_TEAMS, { userId: userAri(accountId) });
      return nodes(data, 'teams').map((t) => t.displayName).filter((n) => typeof n === 'string' && n);
    },
  };
}

/** Real requester, as the viewing user. Never throws; failures come back as { errors }. */
export function forgeGraphRequester(forgeApi) {
  return async (query, variables) => {
    try {
      const res = await forgeApi.asUser().requestTeamworkGraph(query, variables);
      const body = await res.json();
      return { data: body?.data ?? null, errors: body?.errors ?? (res.ok ? [] : [{ message: `HTTP ${res.status}` }]) };
    } catch (e) {
      return { data: null, errors: [{ message: String(e?.message ?? e) }] };
    }
  };
}
