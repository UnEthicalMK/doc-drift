// Drift signals: compare a page against the Jira issues it references and
// decide whether the page is likely out of date. Placeholder until the signal
// rules from the spec are implemented.

/** @returns {{ level: 'unknown', reasons: string[] }} */
export function evaluateDrift() {
  return { level: 'unknown', reasons: [] };
}
