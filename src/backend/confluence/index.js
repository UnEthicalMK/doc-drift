// Confluence access. Note from the spikes: asApp() can get 404 for pages in
// spaces the app user cannot see, while asUser() works. Read page bodies as
// the user where possible, and treat a 404 from asApp as "no access".
export {};
