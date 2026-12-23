# @indexnetwork/pi-durable-postgres

PostgreSQL storage for [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable). The hosted negotiator (`services/api`, `hosted-agents`) keeps its durable work here, so a deploy or crash resumes it instead of dropping it.

Vendored from [`@gscode1/pi-durable-postgres`](https://github.com/gscode1/pi-durable-postgres) 0.4.0 (commit `2663a47`, MIT, itself a fork of `@netzlabor/pi-durable-postgres`) and ported to pi-durable 1.11.0. The port changed one thing: `CommitResult` now carries `kind: "stored" | "refused"`. The pi packages are pinned exactly, so every pi upgrade is a deliberate change here.

What Index adds, in `src/open.ts`:

- **`openPiStorage`** creates schema `pi_durable`, waits for the process a deploy replaces to release the schema lock (retrying every 2s, 120s by default), then claims it and applies the storage's migrations.
- **Environment guard.** Table `pi_durable.environment` names the environment that wrote the schema. When a dev branch is reset from prod, the copy names `main`; opening it as `dev` drops pi's tables first, so dev never runs prod's pending work. Index's own records then rebuild what dev owes.
- **Purge.** Each open deletes tasks that finished more than 7 days ago.

Use a direct Postgres endpoint (Neon's without `-pooler`): a transaction pooler breaks the session lock.

Tests: `PI_DURABLE_POSTGRES_TEST_URL=<direct url> bun run test` runs pi's own storage conformance suite, one schema per case.
