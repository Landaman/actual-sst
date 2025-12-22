import * as apiKeysApp from '../src/app-api-keys.js';

import { createHandler } from './common.js';

/** Handles creating, listing, and revoking budget API keys */
export const handle = await createHandler('/api-keys', apiKeysApp.handlers);
