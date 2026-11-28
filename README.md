# Doc Drift

Doc Drift is a Forge app for Confluence (with optional Jira) that spots documentation drifting out of sync with the work it describes. It reads the Jira issues and pages a Confluence page links to, compares the page against what has changed since, and flags pages that are probably stale: in the page byline, on a space dashboard and in a Jira issue panel.

Built for Atlassian Codegeist 2026. Product spec: https://claude.ai/artifact/94XcLo2toRAKQdQw3Zoar6

Status: project skeleton. The only implemented logic so far is the storage-format link parser (`src/backend/parsers/storageLinks.js`); every Forge handler is a placeholder.

## How it fits together

| Module (manifest.yml) | Purpose |
|---|---|
| `confluence:contentBylineItem` | Drift badge under the page title; `dynamicProperties` sets the label per page |
| `confluence:spacePage` | Space dashboard of drifting pages |
| `confluence:globalSettings` | Admin settings and demo-data loader |
| `jira:issuePanel` | Shows which docs reference the issue and whether they are stale |
| `scheduledTrigger` (daily) | Nightly rescan |
| `trigger` (`avi:confluence:created:page`, `avi:confluence:updated:page`, `avi:jira:updated:issue`) | Rescan on change. `ignoreSelf` is set on the Jira trigger only: Forge lint rejects it on Confluence events, so the Confluence handler must ignore the app's own edits itself |
| `consumer` (queue `doc-drift-scan`) | Async page scans |
| `sql` (`main`) | Forge SQL storage for scan results |

Compatibility: **Confluence is required, Jira is optional** (`app.compatibility`). No web triggers: they cost the app its "Runs on Atlassian" eligibility.

```
src/
  index.js              Forge function entry points
  backend/
    parsers/            pure parsers (storage format -> links)
    signals/            drift rules
    jira/ confluence/   product API access
    graph/              Teamwork Graph queries
    store/              Forge SQL
    scan/               scan pipeline + queue consumer
    resolvers.js        UI Kit resolvers
  frontend/
    byline/ dashboard/ settings/ issuePanel/   UI Kit screens
test/                   node --test unit tests
```

## Scopes and why

| Scope | Why |
|---|---|
| `read:confluence-content.summary` | Page metadata for the byline and dashboard; required by Confluence page events |
| `read:page:confluence` | Read page bodies (storage format) to find linked issues and pages; check which pages a viewer can read |
| `read:space:confluence` | List spaces and their pages for the nightly run and "Scan this space now"; space-admin check |
| `read:user:confluence` | "Owner gone": account status of page owners (`users-bulk`; only the status is kept, never names or emails) |
| `read:confluence-user` | "Load demo data": check that the clicking user is a Confluence site admin |
| `read:jira-work` | Read referenced issues, their status changes, incidents and remote links; visible projects |
| `read:graph:page:confluence` | Teamwork Graph: page owners, contributors and linked pages |
| `read:graph:user:atlassian` | Teamwork Graph: user nodes (owners, contributors) |
| `read:graph:team:atlassian` | Teamwork Graph: the user's teams |
| `storage:app` | Forge storage for app settings |
| `write:space:confluence` | "Load demo data": create the "Doc Drift demo" space (as the admin) |
| `write:page:confluence` | "Load demo data": create the demo pages (as the admin) |
| `delete:page:confluence` | "Remove demo data": delete only the demo pages Doc Drift created |
| `delete:space:confluence` | "Remove demo data": delete only the demo space Doc Drift created |
| `write:jira-work` | "Load/Remove demo data": create, transition, link and delete only the demo issues Doc Drift created |

The write and delete scopes are used only by the demo loader, only when a site admin clicks it, and only on things it recorded creating.
Note: Atlassian gives Forge apps that hold a write scope the default Admin role in Confluence spaces created after install
(https://support.atlassian.com/organization-administration/docs/manage-app-access-in-confluence-spaces/), so the demo space is
readable by background scans.

## Development setup

All Forge work runs in WSL (Ubuntu) with Node via nvm and the Forge CLI. The Forge runtime is `nodejs24.x`, while local development uses Node 22. Keep code compatible with both.

```bash
npm install
npm test          # unit tests (node --test, no extra dependencies)
forge lint
```

Deploy and install to a development site. **Install order matters: Confluence first, then Jira.**

```bash
forge deploy -e development
forge install -e development --site <your-site>.atlassian.net --product confluence
forge install -e development --site <your-site>.atlassian.net --product jira
forge install list        # one installation: Confluence (required) + Jira connected
```

After a scope change, run `forge install --upgrade -e development --site <site> --product confluence`. That also upgrades the Jira connection. Adding scopes counts as a major version (`forge deploy --approve MAJOR_VERSION_RULE`).

Installing from a sharing link: the install dialog fixes Confluence and shows an unticked **Jira** checkbox under "Select any additional Atlassian apps that you would like to connect this app to". **Tick Jira**, or the Jira features stay off.

## Lessons from the spikes

- `/rest/api/3/search/jql` rejects unbounded JQL (HTTP 400). Always add a restriction.
- `asApp()` can get 404 for pages in spaces the app cannot see; `asUser()` works. Read page bodies as the user where possible.
- A Jira smart link pasted into a page is stored as `<ac:structured-macro ac:name="jira">` with a `key` parameter. Page links are stored as `<ac:link><ri:page ri:content-title=...>`.
- Publishing a page that mentions an issue adds a Jira remote link automatically (`relationship: "mentioned in"`). Linking from Jira gives `relationship: "Wiki Page"`. Both carry `globalId` `appId=...&pageId=<id>`.
- Teamwork Graph curated queries return HTTP 200 with `data` (and `errors` on failure). Owners and linked pages can be empty.
