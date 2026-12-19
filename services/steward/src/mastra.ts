import { Mastra } from '@mastra/core/mastra';

import { memory } from './memory';
import { storage } from './storage';

export { storage };

/** The steward's Mastra instance. Tasks 7–10 register workflows, memory and the chat agent here. */
export const mastra = new Mastra({
  storage,
  memory: { steward: memory },
});
