// Drift signals: compare a page against the Jira issues and incidents it
// references and decide whether the page is likely out of date.
export {
  scorePage,
  finaliseEvidence,
  collectEvidence,
  colourFor,
  badgeLabel,
  parseTimestamp,
  formatDay,
  DEFAULT_POINTS,
  IGNORE_LABEL,
} from './score.js';
