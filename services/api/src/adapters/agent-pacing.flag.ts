/**
 * @returns Whether the personal agent paces accepts itself (the pacing model):
 * no inbox brake, no proposal slots, no fixed daily share, and no deadline
 * while agents negotiate. Code keeps only the fee, the balance, the daily
 * safety ceiling, and the people's window once both agents agree. Off by
 * default, and only on together with `AGENT_BUDGET_ENABLED`.
 *
 * Read on every call, never cached, so a module evaluated early sees the same
 * answer as the code that runs later.
 */
export function pacingEnabled(): boolean {
  return process.env.AGENT_BUDGET_ENABLED === 'true' && process.env.AGENT_PACING_ENABLED === 'true';
}
