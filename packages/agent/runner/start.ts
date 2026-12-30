import { IndexClient } from "@indexnetwork/client";

import { createModel, createPacer } from "../src/index.ts";

import { startRunner } from "./runner.ts";

const stamp = (): string => new Date().toLocaleTimeString("en-GB");

const client = new IndexClient();
const model = createModel();

const me = await client.me();
console.log(`${stamp()} ${me.name ?? me.id} on ${process.env.INDEX_API_URL ?? "http://localhost:3001"}`);
console.log(`${stamp()} waking on events only. Ctrl-C to stop.`);

// Every accept is paid for from the owner's discovery fees, so the pacer decides whether it goes now or waits for room.
const pacer = createPacer({ model, readBudget: () => client.getBudget(), log: (line) => { console.log(`${stamp()} ${line}`); } });

const runner = startRunner({
  client,
  model,
  negotiate: pacer.hook,
  // An answer, an expiry or a new introduction changes the owner's room: look again at what waits.
  onIntroductionChange: async () => {
    const result = await pacer.relook(me.id, async (opportunityId, turn) => {
      try {
        await client.submitTurn(opportunityId, turn);
        return true;
      } catch {
        return false;
      }
    });
    if (result.accepted || result.dropped) console.log(`${stamp()} pacing: ${result.accepted} accepted, ${result.waiting} waiting`);
  },
  log: (line) => { console.log(`${stamp()} ${line}`); },
  onError: (error) => { console.error(`${stamp()} error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); },
});

process.on("SIGINT", () => {
  runner.stop();
  process.exit(0);
});
