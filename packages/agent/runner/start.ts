import { IndexClient } from "@indexnetwork/client";

import { createBudgetGate, createModel } from "../src/index.ts";

import { startRunner } from "./runner.ts";

const stamp = (): string => new Date().toLocaleTimeString("en-GB");

const client = new IndexClient();
const model = createModel();

const me = await client.me();
console.log(`${stamp()} ${me.name ?? me.id} on ${process.env.INDEX_API_URL ?? "http://localhost:3001"}`);
console.log(`${stamp()} waking on events only. Ctrl-C to stop.`);

const runner = startRunner({
  client,
  model,
  // Every accept is paid for from the owner's agent budget, so each one is paced and judged first.
  negotiate: createBudgetGate({ model, readBudget: () => client.getBudget(), log: (line) => { console.log(`${stamp()} ${line}`); } }),
  log: (line) => { console.log(`${stamp()} ${line}`); },
  onError: (error) => { console.error(`${stamp()} error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); },
});

process.on("SIGINT", () => {
  runner.stop();
  process.exit(0);
});
