import { Mastra } from '@mastra/core/mastra';

import { memory } from './memory';
import { storage } from './storage';

export { storage };

/**
 * The steward's Mastra instance. The owner chat agent (`agent.ts`) is deliberately
 * not registered here: standalone, it has no memory and persists nothing of a run.
 */
export const mastra = new Mastra({
  storage,
  memory: { steward: memory },
});
