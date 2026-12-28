# AGENTS.md

GitHub webhook service for the always-on coding agent. It is a [Hono](https://hono.dev) app on Bun.
It runs behind nginx on loopback and dispatches accepted jobs to an Ovis host through `@ovis/sdk`.
The design is in `docs/plan.md` (security plan) and `docs/server.md` (host setup, Phase 5).

## Run

- `bun install`
- `bun run dev` starts the server on <http://localhost:3000> with hot reload. It is for humans; do not start it to check your work.
- `bun run start` starts the server without hot reload.
- `bun test` runs only the tests in `test/` (`bunfig.toml` sets the test root so the submodule tests do not run).
- `bunx --bun tsc --noEmit` type-checks the project. TypeScript is not in `package.json`; `bunx` runs it.

## Layout

- `src/app.ts` - Hono app: routes, check order, and the default export for the Hono CLI.
- `src/index.ts` - Bun server entry. The default export is `{ fetch, hostname, port }`; it binds `HOST`/`PORT` (default `127.0.0.1:3000`). `export default app` would make Bun bind `0.0.0.0`; keep the object form.
- `src/config.ts` - env parsing and validation (`loadConfig`, `ConfigError`, `OVIS_AGENTS`). Config loads on the first request so importing `src/app.ts` needs no env.
- `src/signature.ts` - HMAC-SHA256 check with `timingSafeEqual`.
- `src/policy.ts` - event/action, payload validation, repo allowlist, sender checks, and the trigger check (`isRepoAllowed`, `mentionsAgent`, `evaluateWebhook`).
- `src/validation.ts` - Ajv validator compiled at startup from `src/webhook-schema.json` (`eventSchemaKey`, `validateEventPayload`).
- `src/webhook-schema.json` - generated request schema for the 4 accepted events. Do not edit by hand; run `bun run schema:generate`.
- `scripts/generate-webhook-schema.ts` - builds `src/webhook-schema.json` from `@octokit/openapi-webhooks` using the `PICK_TREES` field list.
- `src/store.ts` - SQLite (`bun:sqlite`): delivery dedup and per-issue/PR locks. It loads `bun:sqlite` with `process.getBuiltinModule` so the Hono CLI, which runs the app on Node, can import `src/app.ts`.
- `src/agent-client.ts` - Ovis dispatch through `@ovis/sdk/core`: workspace lookup, prompt build, `sessions.spawn`, `AgentDispatchError`.
- `src/job.ts` - `AgentJob` type.
- `src/logger.ts` - one-line JSON decision logs.
- `test/` - `bun:test` tests and `test/helpers.ts`.
- `test/fixtures.ts` - small webhook payloads with the fields the service reads.
- `test/schema.test.ts` - checks the fixture fields against GitHub's official OpenAPI webhook schema (`@octokit/openapi-webhooks`) with Ajv. `required` lists are stripped before compile so the fixtures can stay small; present fields must still match type and enum.

## Webhook flow (`POST /webhooks/github`)

Keep this check order in `src/app.ts`:

1. `POST` only. Other methods get `405` with `Allow: POST`.
2. Body limit with `bodyLimit` from `hono/body-limit` (`WEBHOOK_MAX_BODY_BYTES`): `413`.
3. HMAC-SHA256 check of the raw body against `X-Hub-Signature-256`: `401`.
4. `X-GitHub-Delivery` is required (`400`). A delivery already in SQLite returns `202 duplicate`.
5. `X-GitHub-Event` is required (`400`). A body that is not a JSON object returns `400`.
6. Policy in `src/policy.ts`: repo allowlist, human sender only (reject `type != "User"` and `AGENT_BOT_LOGINS`), sender in `WEBHOOK_ALLOWED_SENDERS`, then the trigger: the text mentions `AGENT_MENTION`, or the issue/PR author is in `AGENT_BOT_LOGINS`. A skipped webhook returns `202 ignored` with the reason.

   After the event and action gate, the payload is validated against `src/webhook-schema.json` (generated from GitHub's official OpenAPI spec). The action is a literal enum (`created`, `submitted`, `opened`) and the fields the policy reads have spec types and required flags. A missing or wrongly typed field returns `400 invalid_payload`.
7. Per-repo and per-issue/PR lock in SQLite (`WEBHOOK_LOCK_TTL_SECONDS`; `0` disables it): a held lock returns `202 busy`.
8. Dispatch to Ovis. Success: `202 accepted`. Failure: release the lock, delete the delivery row, return `503 agent_unavailable`. A GitHub redelivery, including with the same delivery ID, then works.

`GET /healthz` returns `{ "ok": true }`. Other paths return `404`.

Accepted events and actions: `issue_comment` (`created`), `pull_request_review_comment` (`created`), `pull_request_review` (`submitted`), `issues` (`opened`).

## Ovis dispatch

- `createOvisClient` builds `createNativeClient` from `@ovis/sdk/core` with `OVIS_URL`, one of `OVIS_TOKEN`/`OVIS_DEVICE_TOKEN`, `OVIS_MACHINE_ID`, and `x-ovis-client: slop-orchestrator`.
- Workspace per repo: `workspaces.list()`, then a workspace whose `worktree.repo_name` is the repo name (a non-linked worktree first), else a workspace whose label is `owner/repo` or the repo name. No match fails with `workspace_not_found`.
- `sessions.spawn({ workspaceId, agent: OVIS_AGENT, prompt, label: "#<number> <owner/repo>", signal })`. The host opens an agent tab and sends the prompt. `OVIS_AGENT` is one of `codex`, `claude`, `agy`, `pi`.
- `buildPrompt` adds repository, target, title, comment or review, link, then `OVIS_PROMPT_SUFFIX`. Control characters are removed and the text is cut at 20000 characters (the host limit).
- One `AbortSignal.timeout(OVIS_TIMEOUT_MS)` covers the calls (default `8000`). Keep nginx `proxy_read_timeout` above it.
- A host `reason` or a missing `receipt.ok` is a failed dispatch. `dispatch` is injectable in `createApp` (`AppOptions.dispatch`); tests use a fake dispatch.

## Configuration

All settings come from env vars. See `.env.example`. A bad value throws `ConfigError` on the first request.

- Required: `GITHUB_WEBHOOK_SECRET`, `OVIS_URL`, one of `OVIS_TOKEN`/`OVIS_DEVICE_TOKEN`, `OVIS_AGENT`, `AGENT_BOT_LOGINS`, `WEBHOOK_ALLOWED_REPOS`, `WEBHOOK_ALLOWED_SENDERS`.
- Optional: `OVIS_MACHINE_ID` (`local`), `OVIS_PROMPT_SUFFIX`, `OVIS_TIMEOUT_MS` (`8000`), `AGENT_MENTION` (`@my-agent`), `WEBHOOK_DB_PATH` (`./data/webhook.sqlite`), `WEBHOOK_MAX_BODY_BYTES` (`2097152`), `WEBHOOK_LOCK_TTL_SECONDS` (`900`), `HOST` (`127.0.0.1`), `PORT` (`3000`).
- `OVIS_URL` must be `https` unless the host is loopback. Do not add `allowInsecureTransport`.
- Set only one of `OVIS_TOKEN` and `OVIS_DEVICE_TOKEN`.

## Ovis SDK submodule

- `vendor/ovis` is a git submodule of <https://github.com/ovis-sh/ovis>, pinned to tag `v0.5.19` (commit `4f89e4a`) with full history. The SDK is `vendor/ovis/packages/sdk` (`@ovis/sdk`, a private workspace package).
- `package.json` lists the four Ovis packages as `workspaces` (`crypto`, `protocol`, `hc`, `sdk`) and depends on `"@ovis/sdk": "workspace:*"`.
- `bunfig.toml` sets `linker = "hoisted"` so `zod`, `@noble/*`, and `base64-js` resolve for files inside the packages.
- `tsconfig.json` excludes `vendor` from root files. Imports into the SDK still put its files in the type-check program, so keep `allowImportingTsExtensions`, `noEmit`, and `moduleResolution: "bundler"`.
- Do not edit files in `vendor/ovis`. Change the submodule commit instead.

## Cautions

- Never log `GITHUB_WEBHOOK_SECRET`, `OVIS_TOKEN`, `OVIS_DEVICE_TOKEN`, signatures, or comment bodies. A log line has delivery ID, event, repository, sender, decision, reason, status, and an optional error code only.
- The webhook answer must be fast. GitHub times out a delivery; never wait for the agent to finish.
- Read the raw body bytes before the HMAC check. Do not decode and re-encode the body first.
- The service binds loopback. Do not bind `0.0.0.0`.
- After you change `PICK_TREES` in `scripts/generate-webhook-schema.ts` or update `@octokit/openapi-webhooks`, run `bun run schema:generate`. `test/schema.test.ts` fails when `src/webhook-schema.json` is out of date. The fixture check there strips `required` before compiling the official schema, so the fixtures stay small; the generated request schema keeps the spec's `required` flags.

## Hono CLI

Run `bunx hono --help` first, and use the CLI instead of a dev server.

The Hono app is `src/app.ts`, not `src/index.ts`. Pass it to the CLI:
`bunx hono routes src/app.ts`, `bunx hono request /healthz src/app.ts --runtime bun`.

## Docs

Fetch <https://hono.dev/llms.txt> to find the page, then fetch it with the `Accept: text/markdown` header, for example `curl -H "Accept: text/markdown" https://hono.dev/docs/guides/best-practices`.
