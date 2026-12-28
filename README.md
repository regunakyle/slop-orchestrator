# slop-orchestrator

The custom GitHub webhook service for the always-on coding agent. It runs behind nginx on
loopback. See `docs/server.md` (host setup, Phase 5) and `docs/plan.md` (security plan).

## What it does

`POST /webhooks/github`:

1. Rejects a missing or oversized body (`413`).
2. Verifies `X-Hub-Signature-256` with HMAC-SHA256 and a timing-safe compare (`401`).
3. Requires `X-GitHub-Delivery` and deduplicates it in SQLite (`202 duplicate`).
4. Checks the event and action (`issue_comment`, `pull_request_review_comment`,
   `pull_request_review`, `issues`).
5. Validates the payload against a schema generated from GitHub's official OpenAPI webhooks
   spec (`src/webhook-schema.json`, Ajv). A missing or wrongly typed field returns
   `400 invalid_payload`.
6. Checks the repository allowlist, the human sender allowlist, and rejects bots and the
   agent's own logins.
7. Checks the trigger: the body mentions `AGENT_MENTION`, or the issue/PR author is the
   agent and the sender is allowlisted.
8. Takes a per-repo/per-issue-or-PR lock, finds the repo workspace on Ovis, opens an agent tab
   with the prompt (`sessions.spawn`), and returns `202 accepted`. If the Ovis call fails, it
   returns `503` so GitHub can redeliver.

`GET /healthz` returns `{ "ok": true }`. Other methods on the webhook path return `405`.

## Run

```sh
bun install
bun test
bun run dev   # http://127.0.0.1:3000, for humans
```

Copy `.env.example` to an env file (for example `/etc/webhook-agent/webhook.env`, mode `600`)
and set the values.

## Configuration

All values come from environment variables. See `.env.example`.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `GITHUB_WEBHOOK_SECRET` | yes | - | HMAC-SHA256 secret for `X-Hub-Signature-256` |
| `OVIS_URL` | yes | - | Ovis host URL; `https`, or `http` only for loopback |
| `OVIS_TOKEN` | one of | - | Shared token (`Authorization: Bearer`) |
| `OVIS_DEVICE_TOKEN` | one of | - | Paired device token (`Authorization: Device`) |
| `OVIS_AGENT` | yes | - | `codex`, `claude`, `agy`, or `pi` |
| `OVIS_MACHINE_ID` | no | `local` | `local`, or a connected PC machine ID |
| `OVIS_PROMPT_SUFFIX` | no | - | Text added to the end of each prompt |
| `OVIS_TIMEOUT_MS` | no | `8000` | Timeout for the Ovis calls, in milliseconds |
| `AGENT_BOT_LOGINS` | yes | - | Comma-separated agent logins to reject as senders |
| `WEBHOOK_ALLOWED_REPOS` | yes | - | `owner/repo`, `owner/*`, or `*` |
| `WEBHOOK_ALLOWED_SENDERS` | yes | - | Human GitHub logins |
| `AGENT_MENTION` | no | `@my-agent` | Trigger mention |
| `WEBHOOK_DB_PATH` | no | `./data/webhook.sqlite` | SQLite state |
| `WEBHOOK_MAX_BODY_BYTES` | no | `2097152` | 2 MiB |
| `WEBHOOK_LOCK_TTL_SECONDS` | no | `900` | `0` disables the lock |
| `HOST` | no | `127.0.0.1` | Keep loopback |
| `PORT` | no | `3000` | |

Set exactly one of `OVIS_TOKEN` or `OVIS_DEVICE_TOKEN`. Keep nginx `proxy_read_timeout`
above `OVIS_TIMEOUT_MS`.

## Dispatch to Ovis

The service uses `@ovis/sdk` (`createNativeClient` from `@ovis/sdk/core`) with `OVIS_URL` and
the token. For each accepted job it:

1. Calls `workspaces.list()` and finds the workspace for the repository: a workspace whose
   `worktree.repo_name` is the repo name (a non-linked worktree first), else a workspace whose
   label is `owner/repo` or the repo name.
2. Calls `sessions.spawn({ workspaceId, agent, prompt, label })`. The agent opens in a new tab
   of that workspace on the selected machine, and the host sends the prompt.
3. Returns `202` after the host confirms the send (`receipt.ok`). A `reason` from the host, a
   missing workspace, or an error returns `503`. The lock is released and the delivery is
   deleted, so a GitHub redelivery can try again.

The prompt is built from the job:

```text
You have a new GitHub request on octo/repo.
Target: issue #7.
Title: Fix the thing
Comment by @alice:
@my-agent please fix this
Link: https://github.com/octo/repo/issues/7#issuecomment-1001
<suffix, if OVIS_PROMPT_SUFFIX is set>
```

Terminal control characters are removed, CRLF becomes LF, and the text is cut at 20000
characters (the host's prompt limit). The target machine comes from `OVIS_MACHINE_ID` (`local`
is the Ovis host itself).

## Ovis SDK submodule

The Ovis SDK is in `vendor/ovis/packages/sdk` (package name `@ovis/sdk`). `vendor/ovis` is a
git submodule of <https://github.com/ovis-sh/ovis> with full history, pinned to tag `v0.5.19`
(commit `4f89e4a`).

```sh
git submodule update --init --recursive   # after a normal clone
git submodule status                      # show the pinned commit
git -C vendor/ovis fetch --tags           # get new tags
git -C vendor/ovis checkout v0.5.20       # switch the submodule to a tag
git add vendor/ovis                       # record the new submodule commit
```

`@ovis/sdk` is a private workspace package. The root `package.json` lists the four Ovis packages
(`@ovis/sdk`, `@ovis/hc`, `@ovis/protocol`, `@ovis/crypto`) as `workspaces`, with
`"@ovis/sdk": "workspace:*"` as a dependency. `bunfig.toml` sets `linker = "hoisted"` so the
npm dependencies of those packages (`zod`, `@noble/*`, `base64-js`) are in the root
`node_modules` and also resolve for files inside the packages. `vendor/` is excluded from the
`tsc` root files, and `bunfig.toml` limits `bun test` to `./test` so the submodule tests do not
run.

## Files

- `src/app.ts` - routes, check order, and the default Hono app
- `src/index.ts` - Bun server entry: binds `HOST`/`PORT`
- `src/config.ts` - env parsing and validation
- `src/signature.ts` - HMAC-SHA256 check
- `src/policy.ts` - event/action, payload validation, repo, sender, and trigger checks
- `src/validation.ts` - Ajv validator compiled from `src/webhook-schema.json`
- `src/webhook-schema.json` - generated request schema (do not edit by hand)
- `scripts/generate-webhook-schema.ts` - builds `src/webhook-schema.json` from
  `@octokit/openapi-webhooks` (`bun run schema:generate`)
- `src/store.ts` - SQLite deliveries and locks (`bun:sqlite`)
- `src/agent-client.ts` - Ovis SDK dispatch: find the repo workspace, build the prompt, `sessions.spawn`
- `src/job.ts` - job type
- `src/logger.ts` - one-line JSON decision logs (no secrets)

## Checks

```sh
bun test
bunx hono routes src/app.ts
bunx hono request /healthz src/app.ts --runtime bun
```

`bun test` also checks the fields of the test fixtures in `test/fixtures.ts` against
GitHub's official OpenAPI webhook schema (`@octokit/openapi-webhooks`, with Ajv).

After a change to `scripts/generate-webhook-schema.ts` or after updating
`@octokit/openapi-webhooks`, run:

```sh
bun run schema:generate
```

`test/schema.test.ts` fails when `src/webhook-schema.json` is out of date.
