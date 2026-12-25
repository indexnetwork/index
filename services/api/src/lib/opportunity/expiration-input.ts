import { z } from 'zod';

export const expirationInput = z.string().datetime({ offset: true }).refine(
  (value) => new Date(value).getTime() > Date.now(),
  'expiresAt must be a future timestamp',
);
