import { MockLanguageModelV3 } from 'ai/test';
import { expect, test } from 'bun:test';

import { introducible } from './introducible.ts';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const user = { id: 'gio', name: 'Gio' };
const intent = { id: 'intent', statement: 'Meet founders hiring a founding engineer in New York.' };

/** A model that calls `decide` once with `show`, then stops. */
function deciding(show: string, seen?: (prompt: string, system: string) => void) {
  let step = 0;
  return new MockLanguageModelV3({ doGenerate: async (input) => {
    step += 1;
    if (step > 1) return { content: [{ type: 'text', text: 'Done.' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
    const text = (role: string) => JSON.stringify(input.prompt.find((message) => message.role === role)?.content ?? '');
    seen?.(text('user'), text('system'));
    return {
      content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'decide', input: JSON.stringify({ show }) }],
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage, warnings: [],
    };
  } });
}

test('the agent decides as the principal\'s agent, reading their other intents', async () => {
  let prompt = '';
  let system = '';
  const decision = await introducible({
    user, intent, model: deciding('asked', (p, s) => { prompt = p; system = s; }),
    others: [{ statement: 'Quietly leaving my current job.', private: true }, { statement: 'Find a climbing partner.' }],
  });
  expect(decision).toBe('asked');
  expect(system).toContain("Gio's agent");
  expect(prompt).toContain('(private) Quietly leaving my current job.');
  expect(prompt).toContain('- Find a climbing partner.');
});

test('a decision outside the three is not recorded', async () => {
  expect(await introducible({ user, intent, model: deciding('maybe') })).toBeUndefined();
});
