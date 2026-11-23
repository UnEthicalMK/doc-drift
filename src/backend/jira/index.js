// Jira access. Notes from the spikes:
// - /rest/api/3/search/jql rejects unbounded JQL; always add a restriction
//   (project, keys or a date range).
// - Remote links (GET /rest/api/3/issue/{key}/remotelink) carry
//   globalId "appId=...&pageId=<id>" for Confluence pages, with relationship
//   "mentioned in" (automatic) or "Wiki Page" (linked from Jira).
export {};
