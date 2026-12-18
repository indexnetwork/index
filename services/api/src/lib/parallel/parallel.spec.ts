import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import OpenAI from 'openai';

import { enrichUserProfile } from './parallel';

const profile = {
  identity: { name: 'Test Person', bio: 'Builds discovery tools.', location: 'New York' },
  narrative: { context: 'An engineer building discovery tools.' },
  attributes: { skills: ['Engineering'], interests: ['Discovery'] },
  socials: { twitter: 'https://x.com/testperson', linkedin: 'https://linkedin.com/in/testperson', github: 'https://github.com/testperson' },
  confidentMatch: true,
  isHuman: true,
};

describe('public profile research', () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof OpenAI.prototype, 'fetchWithTimeout'>>;
  let originalKey: string | undefined;
  beforeEach(() => {
    originalKey = process.env.PARALLELS_API_KEY;
    process.env.PARALLELS_API_KEY = 'test-key';
    fetchSpy = spyOn(OpenAI.prototype, 'fetchWithTimeout');
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    if (originalKey === undefined) delete process.env.PARALLELS_API_KEY;
    else process.env.PARALLELS_API_KEY = originalKey;
  });

  function respond(text: string, status = 'completed') {
    fetchSpy.mockResolvedValue(Response.json({
      id: 'resp_test', object: 'response', status,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
    }));
  }

  test('uses web research with the schema and preserves normalized profile data', async () => {
    respond(JSON.stringify(profile));
    const result = await enrichUserProfile({ name: 'Test Person', email: 'test+alias@example.com', telegram: 'testperson' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://api.parallel.ai/v1/responses');
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe('parallel');
    expect(body.text.format.type).toBe('json_schema');
    expect(body.input).toContain('Test Person');
    expect(body.input).toContain('Telegram: testperson');
    expect(result?.identity.bio).toBe(profile.identity.bio);
    expect(result?.socials).toEqual({ twitter: 'testperson', linkedin: 'testperson', github: 'testperson' });
  });

  test('preserves a genuine negative match', async () => {
    respond(JSON.stringify({ ...profile, confidentMatch: false }));
    expect((await enrichUserProfile({ name: 'Unknown Person' }))?.confidentMatch).toBe(false);
  });

  test.each(['', '{}', 'not json'])('rejects invalid output instead of reporting no match: %s', async (text) => {
    respond(text);
    await expect(enrichUserProfile({ name: 'Test Person' })).rejects.toThrow();
  });

  test('rejects incomplete research even if the partial text looks valid', async () => {
    respond(JSON.stringify(profile), 'incomplete');
    await expect(enrichUserProfile({ name: 'Test Person' })).rejects.toThrow('did not complete');
  });

  test('surfaces provider errors to every caller', async () => {
    fetchSpy.mockResolvedValue(Response.json({ error: { message: 'Unavailable' } }, { status: 503 }));
    await expect(enrichUserProfile({ name: 'Test Person' })).rejects.toThrow();
  });

  test('accepts a Telegram hint alone and skips requests with no identifiers', async () => {
    respond(JSON.stringify(profile));
    await enrichUserProfile({ telegram: 'testperson' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await enrichUserProfile({})).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
