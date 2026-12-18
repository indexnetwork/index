import { useAuthenticatedAPI } from '../lib/api';

export interface WrappedCharacter {
  name: string;
  description: string;
  /** The picture as a data URL; null when it could not be drawn yet. */
  image: string | null;
}

export interface Wrapped {
  year: number;
  /** Null when you have no intents this year, or the character could not be made. */
  character: WrappedCharacter | null;
}

export const createWrappedService = (api: ReturnType<typeof useAuthenticatedAPI>) => ({
  // The signed-in person's own Wrapped; there is no way to ask for another person's.
  mine: async (options?: { signal?: AbortSignal }): Promise<Wrapped> => {
    const res = await api.get<{ wrapped: Wrapped }>('/wrapped', options);
    return res.wrapped;
  },
});
