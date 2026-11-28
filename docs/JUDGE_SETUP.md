# Doc Drift: setup for judges

About 5 minutes. You need to be a site admin of a Confluence Cloud site. Jira on the same site is optional but recommended:
without it, only "Broken references" and "Owner gone" can show.

## 1. Install

1. Open the installation link we shared and pick your site.
2. The install screen fixes **Confluence** and shows an **unticked "connect to Jira" checkbox**. **Tick it** if your site has Jira.
   (If you skip it, Doc Drift still works on Confluence alone; the settings page tells you how to connect Jira later.)
3. Review the permissions and accept. One installation covers both Confluence and Jira.

Notes from our own test install (production 2.0.0 on a fresh Developer site, 28 Nov 2026):
- The install itself took under 2 minutes; Doc Drift set up its storage on first use with no further steps.
- On that site, Doc Drift could read every space straight away (background scans: 4 of 4 pages read, 0 unreadable).

## 2. Check it is running

- **Any Confluence page:** under the title you'll see **"Doc Drift: not scanned"**. Click it, then **Rescan now**.
  The badge becomes green ("No drift found"), amber ("Check: N reasons") or red ("Drifted: N reasons"), with the evidence for each reason.
- **Space dashboard:** in a space's sidebar, **Space apps → Doc Drift**. Shows every scanned page with status, score and how many
  pages link to it. **Scan this space now** scans the whole space in the background (a few seconds for a small space).
- **Settings:** Confluence **Settings (gear) → Apps → Doc Drift settings**. Shows whether Jira is connected, spaces Doc Drift
  can't read in the background (with fix steps), the last scans and the scoring table.

A nightly run scans changed pages automatically; edits and Jira status changes rescan the affected pages within seconds.

## 3. See every signal in one minute: "Load demo data"

On the settings page, under **Demo data** (site admins only):

1. **Jira project for demo issues:** pick any project you can create issues in.
2. **Jira Service Management project for the demo incident (optional):** pick a JSM project to see "Incident cited it".
   Without one, the incident is created in the first project and the page notes that.
3. Click **Load demo data**. In our tests this took about 15 seconds.

It creates a **"Doc Drift demo"** space (key DOCDRIFT) with four pages, and three issues:

| Page | Expected badge | Why |
|---|---|---|
| Payments rollback runbook | red, 30 | its tracking issue moved to Done after the page was last edited |
| On-call escalation guide | amber, 25 | an incident linked the page after its last edit |
| Checkout integration notes | amber, 20 | links to an issue that was deleted and to a page that doesn't exist |
| Team onboarding checklist | green | nothing has changed |

The badges appear within about a minute (background scan). Doc Drift gets the Admin role in the new space automatically
(Atlassian gives apps with write permissions that role in spaces created after install), so no space setup is needed.

**Remove demo data** deletes only what Doc Drift created: the demo space, its pages and the demo issues.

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

Scores, evidence (issue keys, page ids, dates) and who clicked "Still accurate" (account id only). It never stores names,
emails or page text.
