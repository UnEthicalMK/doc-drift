// Scan pipeline: page -> links (parsers) -> Jira state -> drift signals -> store.
// Runs from the async queue consumer, the nightly trigger and product events.
export {};
