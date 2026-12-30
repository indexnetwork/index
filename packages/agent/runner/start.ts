import { IndexClient } from "@indexnetwork/client";

import { createModel } from "../src/index.ts";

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
  // An outside negotiator accepts on its own judgement; Index holds only the balance and the daily ceiling.
  log: (line) => { console.log(`${stamp()} ${line}`); },
  onError: (error) => { console.error(`${stamp()} error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); },
});

process.on("SIGINT", () => {
  runner.stop();
  process.exit(0);
});
