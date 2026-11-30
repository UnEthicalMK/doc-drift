// Real dependencies for Forge entry points (tests build their own fakes).
import api from '@forge/api';
import { Queue } from '@forge/events';
import { forgeRequester } from './http.js';
import { createConfluenceClient } from './confluence/index.js';
import { createJiraClient } from './jira/index.js';
import { createStore } from './store/index.js';
import { createGraphClient, forgeGraphRequester } from './graph/index.js';
import { SCAN_QUEUE } from './scan/auto.js';

let cached;

export function realDeps() {
  if (!cached) {
    const request = forgeRequester();
    cached = {
      confluence: createConfluenceClient({ request }),
      jira: createJiraClient({ request }),
      store: createStore(),
      queue: new Queue({ key: SCAN_QUEUE }),
      graph: createGraphClient({ requestGraph: forgeGraphRequester(api) }),
    };
  }
  return cached;
}
