// Real dependencies for Forge entry points (tests build their own fakes).
import { forgeRequester } from './http.js';
import { createConfluenceClient } from './confluence/index.js';
import { createJiraClient } from './jira/index.js';
import { createStore } from './store/index.js';

let cached;

export function realDeps() {
  if (!cached) {
    const request = forgeRequester();
    cached = {
      confluence: createConfluenceClient({ request }),
      jira: createJiraClient({ request }),
      store: createStore(),
    };
  }
  return cached;
}
