# Doc Drift: setup for judges

About 5 minutes. You need to be a site admin of a Confluence Cloud site. Jira on the same site is optional but recommended:
without it, only "Broken references" and "Owner gone" can show.

## 1. Install

**Installation link:** [Install Doc Drift](https://developer.atlassian.com/console/install/33e3ffe8-3d6f-45ca-bb3d-c673eebffdd6?signature=AYABeHazF1%2FypL1bOlyed3nbBNEAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBXDz7Ov1Exbq6rwM72jiA6QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDHNcsEFaU1LefQhQ4wIBEIA7ZX3eyaqQDHF0nhBBTNqGwS15gy3mOMOe0ORvMsjc47nu2oYiP3VTs9q1q5QUj7WjZ%2FHjHBAdsm78RQ8AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHQCv%2BI%2FEJ%2F4bhQ3nTLRIOHAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9yQbld8PCXDU3UTcAgEQgDt5%2B5D%2BjGsv8uG8OJEDZPDU25BxscNQJ7V%2BqjsbSSSQpb9pXj%2BGak7PGaP7pchKwil6Xlk4932mbo1TPgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAfMuSV9xa21y2FJfgYmiDLwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz5Pd90i2FckUrrNj4CARCAO%2BJlzzgaq4SaDEdkxPUHsW8VJyvUB2YiU4qxwt9FlP2350W8omefDbsGYYVA0B4b14qHBLhdolAfKsmPAgAAAAAMAAAQAAAAAAAAAAAAAAAAAOoM0eGeNtww1JrhVMPb0Wj%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ4EVG79%2BKUJBqcXKR5Qec9u%2FcaWjk8LRQlQ7zZp%2B%2FxmSM%2FaUW3FfJjXGYgqnRI1h9F1DvqUerC0c2mgiHcOhg1BMA%3D&product=confluence&product=jira)

1. Open the link (sign in to Atlassian if asked). The page shows **doc-drift, by Mukunthan (Independent developer), for
   Confluence, Jira**, links to the privacy policy, the support contact, and the list of permissions. Click **Get app**.
2. In the **Install 'doc-drift' by Independent developer** dialog, choose your site under **Select a site to install this
   app on** (it lists only sites you're an admin of).
3. **This app will be installed on: Confluence** is fixed. Under **Select any additional Atlassian apps that you would like
   to connect this app to**, **tick Jira** (it starts unticked). If you skip it, Doc Drift still works on Confluence alone.
4. Click **Install**. There is no separate consent screen: the permissions are the list on the first page. Each app
   shows "Installing…", then "Installation successful" (on our test, about 1 minute for Confluence and another 35
   seconds for Jira). One installation covers both Confluence and Jira.

Privacy policy and terms: https://gist.github.com/UnEthicalMK/075b73598c3eab16569e72fe7b1462f2 ·
Support: darkheist6@gmail.com

Notes from our own test install through this link (production 2.5.0 on a Developer site, 28 Nov 2026):
- The install took about 1 minute 40 seconds; Doc Drift set up its storage on first use with no further steps.
- Doc Drift could read every space straight away. Its first nightly run, a few hours after install, scanned every
  page on the site (12 of 12, 0 unreadable). Use **Scan this space now** if you don't want to wait.

## 2. Check it is running

- **Any Confluence page:** under the title you'll see **"Doc Drift: not scanned"**. Click it, then **Rescan now**.
  The badge becomes green ("No drift found"), amber ("Check: N reasons") or red ("Drifted: N reasons"), with the evidence for each reason.
- **In the same dialog, from Teamwork Graph:**
  - **Who can fix this:** the page's owner, creator and contributors (Teamwork Graph curated queries
    `confluencePageOwners`, `confluencePageCreator`, `confluencePageContributors`), each with their teams
    (`atlassianUserInTeams`) and an "Account deactivated" label if Confluence reports the account closed.
  - **Linked pages that may also be affected:** pages this one links to (`confluencePageLinkedConfluencePages`) plus links
    Doc Drift found while scanning, each with its badge. Only pages you can read are listed.
  - Everything is fetched as you, when the dialog opens, and nothing is stored. If Teamwork Graph has nothing for a page
    (common for older content), the dialog says so and falls back to what Doc Drift recorded.
- **Space dashboard:** in a space's sidebar, **Space apps → Doc Drift**. Shows every scanned page with status, score and how many
  pages link to it. **Scan this space now** scans the whole space in the background (a few seconds for a small space).
- **Jira issue:** open an issue mentioned on a page (or an incident linking a page), click the **Doc Drift** app icon under
  the issue title. The panel lists the Confluence pages tied to that issue that you can read, with their badges and scores.
- **Settings:** Confluence **Settings (gear) → Apps → Doc Drift settings**. Shows whether Jira is connected, spaces Doc Drift
  can't read in the background (with fix steps), the last scans and the scoring table.

A nightly run scans changed pages automatically; edits and Jira status changes rescan the affected pages within seconds.

## 3. See every signal in one minute: "Load demo data"

### Jira projects it needs

- **One Jira project you can create issues in** (any type). On our empty test site we created a team-managed Kanban
  software project, "Doc Drift Demo" (key DDD).
- **Optional, for "Incident cited it": a Jira Service Management project with an "Incident" type.** We created
  "Doc Drift Incidents" (key DDI) from the **IT service management** template. Its issue types include Incident.

You can create these before or after installing Doc Drift; it picks them up within 10 minutes (or straight away when
you load the demo).

### Load it

On the settings page, under **Demo data** (site admins only):

1. **Jira project for demo issues:** pick your software project (e.g. DDD).
2. **Jira Service Management project for the demo incident (optional):** pick your JSM project (e.g. DDI).
   Without one, the incident is created in the first project and the settings page shows a note.
3. Click **Load demo data**. On our test sites it finished in about 15 seconds, and the four badges were in place
   within 15 seconds of the click.

It creates a **"Doc Drift demo"** space (key DOCDRIFT) with four pages, and three issues:

| Page | Expected badge | Why |
|---|---|---|
| Payments rollback runbook | red, 30 | its tracking issue moved to Done after the page was last edited |
| On-call escalation guide | amber, 25 | an incident linked the page after its last edit |
| Checkout integration notes | amber, 20 | links to an issue that was deleted and to a page that doesn't exist (it also links to the runbook, which is fine) |
| Team onboarding checklist | green | nothing has changed |

Open the checkout notes' Doc Drift dialog: **Who can fix this** shows the page owner and their teams, and **Linked pages
that may also be affected** lists the runbook with its red badge, both from Teamwork Graph.

Open DDD-1 (or the incident) in Jira and click the Doc Drift app icon to see the same drift from the Jira side.

The badges appear within about a minute (background scan). Doc Drift gets the Admin role in the new space automatically
(Atlassian gives apps with write permissions that role in spaces created after install), so no space setup is needed.

**Remove demo data** deletes only what Doc Drift created: the demo space, its pages and the demo issues.

### If a "Doc Drift demo" space is already there

**Load demo data** refuses to touch a DOCDRIFT space this installation didn't create, for example one left from an
earlier install. Its pages are still a working demo: open **Space apps → Doc Drift** in that space and click **Scan this
space now** (5 of 5 pages in a few seconds on our test). To start over instead, delete that space and the old demo
issues in Confluence and Jira, then load the demo again.

### If the project list says "No options"

Your Jira has no projects yet. The settings page says so. Create a project in Jira (any type; add a Jira Service Management
project too if you want the incident signal), then reload the settings page.

## 4. If a space shows up under "Spaces Doc Drift can't read in the background"

Some sites manage space access with roles and don't add apps automatically to spaces that existed before the install.
Doc Drift still works there when you open a page (it reads as you), but background scans skip the space. To fix it,
a space admin:

1. Opens **Space settings → Users** (under Space access).
2. Clicks **Add people and agents** and searches for **Doc Drift**.
3. Chooses the role **Viewer** (can view and comment), then **Add** and **Save**.

## What Doc Drift stores

For scanned pages: page id, space id, page title, owner account id, last-edit time, score and badge; the evidence
(issue keys, statuses, dates, linked page ids or titles); which pages link to which issues and pages; and who clicked
"Still accurate" (account id and time). Never page bodies, names or emails. Nothing leaves Atlassian: Doc Drift runs on
Atlassian's Forge platform and makes no calls outside it.

**Uninstalling deletes everything Doc Drift stored** (scores, evidence, confirmations, scan history). Reinstalling
starts from an empty store; pages show "Doc Drift: not scanned" until they are scanned again. Content Doc Drift created
with "Load demo data" (the demo space, pages and issues) stays in Confluence and Jira until you delete it.
