# AGENTS.md

## Project collaboration

- Use subagents to implement coding changes for sms2actual. The primary agent acts as the senior engineer and reviewer, provides implementation guidance, reviews the subagents' diffs, and runs verification without writing application code personally.
- Coordinate ownership of shared files before editing. Have subagents address review findings, then verify the integrated result through the normal entry points and the required checks below.
- Use the local Git repository for branches and commits. Preserve existing user changes and keep this project workflow in the repository's permanent agent instructions.

## Commands

- `npm run check` — full gate in strict order: `format:check` → `lint` → `typecheck` → `test`. Run this before considering work done (no CI exists; this is the only enforcement).
- Single test file: `npx vitest run test/parser.test.ts`. Single test: add `-t 'name'`.
- `npm run lint` uses `--max-warnings 0` — zero-tolerance.
- `npm run build` outputs `dist/src/main.js` (what `npm start` runs); `npm run dev` uses tsx watch.

## Language/toolchain constraints

- ESM + NodeNext: relative imports in TS source **must** end in `.js` (e.g. `./types.js`).
- TypeScript `strict` + `noUncheckedIndexedAccess`.
- ESLint: `@typescript-eslint/no-explicit-any` is intentionally off for SDK boundary casts; unused args/vars must be prefixed `_`.
- Prettier formats everything; run `npm run format` / `npm run lint:fix` rather than hand-fixing style.

## Architecture

Single Fastify service that queues Tasker SMS events, parses them, and imports transactions into Actual Budget. Flow: `server.ts` (HTTP `/v1/sms`, `/v1/events`) → `db.ts` (better-sqlite3 durable queue + audit) → `processor.ts` (retries, enrichment) → `parser.ts` → `routing.ts` → `actual.ts` (Actual import) with `enricher.ts` (OpenCode Go LLM, optional) and `merchant-resolver.ts` (history-first mapping, no LLM on hit).

- `config/parsing.yaml` holds shared English/Arabic recognition and extraction rules plus optional bank-selected message templates; the TypeScript parser engine is shared. Bank identification lives separately in `sms-source.ts` and only feeds routing. Runtime loads parser configuration via `PARSING_CONFIG_PATH`. Regex rule order in the shared grammar is semantic: specific kinds (card payment, transfer) must precede generic ones (purchase).
- Bank IDs, exact sender aliases, legacy message aliases, and import/review disposition live in `config/banks.yaml`. Runtime loads it via `BANKS_CONFIG_PATH`; setup reads the repository registry. New banks with recognized wording require YAML changes only.
- The service never creates Actual accounts or categories. Web setup selects existing IDs. Optional legacy `config/accounts.yaml` names must match existing open names exactly; invalid mappings pause imports while the web UI remains available.
- `actual-connection.ts` owns Actual's single SDK session and encrypts saved connection credentials. `Processor.canProcess` gates queue claims until Actual, account mappings, and the Bank Fees category are ready. Connection changes pause new claims and wait for in-flight work before replacing the SDK session.
- `@actual-app/api` is pinned to an **exact** version (26.9.0, no `^`/`~`) matching the deployed Actual server. Upgrading requires: upgrade Actual server → bump pin → regenerate lockfile → `npm run check` && `npm run build` → rebuild image → smoke test. See README "Upgrading Actual".

## Testing quirks

- Normal tests never contact Actual or OpenCode; no services or env vars are required.
- Live smoke tests are opt-in and destructive: `npm run smoke:actual` refuses to run without `LIVE_ACTUAL_TEST=1` plus explicit credentials (README has the full command). `LIVE_OPENCODE_GO_TEST=1` + `OPENCODE_GO_API_KEY` gates the LLM smoke test.

## Environment & deployment

- Secrets/config are local-only and gitignored: `.env` (from `.env.example`), `.gitenv`, and `config/accounts.yaml` (from `config/accounts.example.yaml`).
- `better-sqlite3` needs native builds; `npm run setup` (scripts/setup-docker.sh) runs the setup CLI inside Docker to avoid host-native SQLite issues. `setup:host` only works if host deps built successfully.
- New deployments use `docker compose up -d` with `compose.yaml`; no `.env` or account YAML is required. Initial owner creation, Actual connection, and account routing happen in the web UI. Generated secrets persist in `/data/runtime-secrets.json`; preserve that file with the SQLite database. Explicit legacy `API_KEY`/`AUTH_SECRET` behavior remains compatible.
- `compose.example.yaml` retains the optional legacy environment/YAML deployment. Networking overrides add a reverse-proxy network or an explicit Actual hostname/IP mapping; the base Compose file has neither assumption.
