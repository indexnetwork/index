/**
 * State for the protocol's graphs, which are plain async functions now.
 *
 * Each field says how an update folds into it and what it starts as, the
 * same rules the LangGraph channels had: a field without a reducer takes the
 * last value written, a field with one folds each update into the current
 * value (the first write to an empty field is taken as is), and a default
 * fills the field before the input arrives. The input and every node's return
 * go through the same rules, and keys outside the state are dropped.
 */

/** One state field: how an update folds into it, and its starting value. */
export interface Field<T> {
  reducer?: (current: T, next: T) => T;
  default?: () => T;
  /** Carries the field's type; never set. */
  readonly type?: T;
}

/** A graph's fields, by name. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each field keeps its own value type
export type Fields = Record<string, Field<any>>;

/** The value of every field, as each node sees it. */
export type StateOf<F extends Fields> = { [K in keyof F]: F[K] extends Field<infer T> ? T : never };

/** What a caller or node may write: any subset of the fields. */
export type UpdateOf<F extends Fields> = Partial<StateOf<F>>;

/**
 * Declares one field.
 * @param spec - Its reducer and default, both optional.
 */
export function field<T>(spec: { reducer?: (current: T, next: T) => T; default?: () => T } = {}): Field<T> {
  return spec;
}

/**
 * The state before any input: every field with a default holds it.
 * @param fields - The graph's fields.
 */
export function startState<F extends Fields>(fields: F): StateOf<F> {
  const state: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(fields)) {
    if (spec.default) state[key] = spec.default();
  }
  return state as StateOf<F>;
}

/**
 * Folds one update into the state. Keys outside the fields are dropped;
 * a key present with `undefined` is still written, as before.
 * @param fields - The graph's fields.
 * @param state - The current state.
 * @param update - The input or a node's return; null writes nothing.
 * @returns The next state.
 */
export function applyUpdate<F extends Fields>(fields: F, state: StateOf<F>, update: object | null | undefined): StateOf<F> {
  if (!update) return state;
  const next: Record<string, unknown> = { ...state };
  for (const [key, value] of Object.entries(update)) {
    const spec = fields[key];
    if (!spec) continue;
    const current = next[key];
    next[key] = spec.reducer && current !== undefined ? spec.reducer(current, value) : value;
  }
  return next as StateOf<F>;
}

/**
 * The state a graph returns: every field that holds a value.
 * @param state - The final state.
 */
export function outputOf<F extends Fields>(state: StateOf<F>): StateOf<F> {
  return Object.fromEntries(Object.entries(state).filter(([, value]) => value !== undefined)) as StateOf<F>;
}

/** A graph a host runs: one call in, the final state out. */
export interface GraphRunner<F extends Fields> {
  /**
   * @param input - The starting fields.
   * @param options - Accepted for older callers; there is no step limit to set.
   */
  invoke(input: UpdateOf<F>, options?: { recursionLimit?: number }): Promise<StateOf<F>>;
}
