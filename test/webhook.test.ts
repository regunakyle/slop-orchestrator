import { describe, expect, test } from "bun:test";
import type { DispatchResult } from "../src/agent-client";
import type { AgentJob } from "../src/job";
import {
  TEST_OVIS_TOKEN,
  TEST_WEBHOOK_SECRET,
  issueCommentPayload,
  issueOpenedPayload,
  reviewCommentPayload,
  reviewPayload,
  sendWebhook,
  setup,
  signBody,
} from "./helpers";

const OK_RESULT: DispatchResult = { workspaceId: "ws-1", paneId: "w1:p1", terminalId: "term-1" };

describe("routing and methods", () => {
  test("GET /healthz returns 200", async () => {
    const { app } = setup();
    const response = await app.request("/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("GET on the webhook path returns 405 with Allow: POST", async () => {
    const { app } = setup();
    const response = await app.request("/webhooks/github");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(await response.json()).toEqual({ ok: false, error: "method_not_allowed" });
  });

  test("unknown paths return 404", async () => {
    const { app } = setup();
    const response = await app.request("/nope");
    expect(response.status).toBe(404);
  });
});

describe("signature verification", () => {
  test("missing signature returns 401 and does not dispatch", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload(),
      signature: null,
    });
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ ok: false, error: "invalid_signature" });
    expect(jobs).toHaveLength(0);
  });

  test("wrong secret returns 401", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload(),
      secret: "wrong-secret",
    });
    expect(result.status).toBe(401);
    expect(jobs).toHaveLength(0);
  });

  test("malformed signature header returns 401", async () => {
    const { app } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload(),
      signature: "sha256=not-hex",
    });
    expect(result.status).toBe(401);
  });

  test("signature over the raw body is required", async () => {
    const { app } = setup();
    const payload = JSON.stringify(issueCommentPayload());
    // Sign a re-serialized payload with extra whitespace instead of the raw body.
    const spaced = JSON.stringify(issueCommentPayload(), null, 2);
    const result = await sendWebhook(app, {
      body: spaced,
      signature: signBody(payload),
    });
    expect(result.status).toBe(401);
  });
});

describe("delivery deduplication", () => {
  test("a duplicate delivery returns 202 duplicate and does not dispatch again", async () => {
    const { app, jobs } = setup();
    const first = await sendWebhook(app, {
      payload: issueCommentPayload(),
      delivery: "delivery-1",
    });
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ ok: true, decision: "accepted" });

    const second = await sendWebhook(app, {
      payload: issueCommentPayload(),
      delivery: "delivery-1",
    });
    expect(second.status).toBe(202);
    expect(second.body).toEqual({ ok: true, decision: "duplicate" });
    expect(jobs).toHaveLength(1);
  });

  test("a missing delivery id returns 400", async () => {
    const { app } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload(),
      delivery: null,
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ ok: false, error: "missing_delivery" });
  });
});

describe("policy decisions", () => {
  test("ignores an edited comment", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload({ action: "edited" }),
    });
    expect(result.status).toBe(202);
    expect(result.body).toEqual({
      ok: true,
      decision: "ignored",
      reason: "action_not_allowed",
    });
    expect(jobs).toHaveLength(0);
  });

  test("ignores a push event and a ping event", async () => {
    const { app } = setup();
    const push = await sendWebhook(app, {
      event: "push",
      payload: { repository: { full_name: "octo/repo" } },
    });
    expect(push.body).toMatchObject({ decision: "ignored", reason: "unsupported_event" });

    const ping = await sendWebhook(app, {
      event: "ping",
      delivery: "delivery-ping",
      payload: { zen: "Keep it logically awesome." },
    });
    expect(ping.status).toBe(202);
    expect(ping.body).toMatchObject({ decision: "ignored", reason: "unsupported_event" });
  });

  test("ignores a repository outside the allowlist", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload({ repo: "someone/else" }),
    });
    expect(result.body).toMatchObject({ decision: "ignored", reason: "repo_not_allowed" });
    expect(jobs).toHaveLength(0);
  });

  test("ignores bots, the agent login, and unknown senders", async () => {
    const { app, jobs } = setup();

    const bot = await sendWebhook(app, {
      payload: issueCommentPayload({ sender: { login: "alice", type: "Bot" } }),
      delivery: "d-bot",
    });
    expect(bot.body).toMatchObject({ decision: "ignored", reason: "bot_sender" });

    const agent = await sendWebhook(app, {
      payload: issueCommentPayload({ sender: { login: "slop-agent[bot]", type: "User" } }),
      delivery: "d-agent",
    });
    expect(agent.body).toMatchObject({ decision: "ignored", reason: "agent_sender" });

    const stranger = await sendWebhook(app, {
      payload: issueCommentPayload({ sender: { login: "mallory", type: "User" } }),
      delivery: "d-stranger",
    });
    expect(stranger.body).toMatchObject({ decision: "ignored", reason: "sender_not_allowed" });
    expect(jobs).toHaveLength(0);
  });

  test("ignores a comment without a mention or agent authorship", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload({ commentBody: "looks fine to me" }),
    });
    expect(result.body).toMatchObject({ decision: "ignored", reason: "trigger_not_matched" });
    expect(jobs).toHaveLength(0);
  });

  test("accepts a comment on an agent-authored PR without a mention", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload({
        isPullRequest: true,
        issueAuthor: "slop-agent[bot]",
        commentBody: "please adjust the tests",
      }),
    });
    expect(result.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.trigger).toBe("agent_author");
    expect(jobs[0]?.target).toEqual({ type: "pull_request", number: 7 });
  });

  test("accepts a review comment with a mention", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      event: "pull_request_review_comment",
      payload: reviewCommentPayload(),
    });
    expect(result.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.event).toBe("pull_request_review_comment");
    expect(jobs[0]?.comment).toMatchObject({ id: 2002, kind: "review_comment" });
    expect(jobs[0]?.target).toEqual({ type: "pull_request", number: 12 });
  });

  test("accepts a submitted review with a mention", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      event: "pull_request_review",
      payload: reviewPayload(),
    });
    expect(result.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.review).toMatchObject({ id: 3003, author: "alice" });
    expect(jobs[0]?.comment).toBeNull();
  });

  test("ignores an unsubmitted review action", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, {
      event: "pull_request_review",
      payload: reviewPayload({ action: "edited" }),
    });
    expect(result.body).toMatchObject({ decision: "ignored", reason: "action_not_allowed" });
    expect(jobs).toHaveLength(0);
  });

  test("accepts an opened issue with a mention and ignores one without", async () => {
    const { app, jobs } = setup();
    const accepted = await sendWebhook(app, {
      event: "issues",
      payload: issueOpenedPayload(),
      delivery: "d-issue-1",
    });
    expect(accepted.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(1);

    const ignored = await sendWebhook(app, {
      event: "issues",
      delivery: "d-issue-2",
      payload: issueOpenedPayload({ issueBody: "no mention here" }),
    });
    expect(ignored.body).toMatchObject({ decision: "ignored", reason: "trigger_not_matched" });
    expect(jobs).toHaveLength(1);
  });

  test("returns 400 for invalid JSON and for a malformed payload", async () => {
    const { app } = setup();
    const badJson = await sendWebhook(app, { body: "{not json" });
    expect(badJson.status).toBe(400);
    expect(badJson.body).toEqual({ ok: false, error: "invalid_json" });

    const noRepo = await sendWebhook(app, {
      delivery: "d-no-repo",
      payload: { action: "created", sender: { login: "alice", type: "User" } },
    });
    expect(noRepo.status).toBe(400);
    expect(noRepo.body).toEqual({ ok: false, error: "invalid_payload" });
  });

  test("returns 400 when a payload field has the wrong type", async () => {
    const { app, jobs } = setup();
    const payload = issueCommentPayload();
    (payload.issue as unknown as Record<string, unknown>).number = "7";
    const result = await sendWebhook(app, { payload });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ ok: false, error: "invalid_payload" });
    expect(jobs).toHaveLength(0);
  });

  test("returns 400 when the event header is missing", async () => {
    const { app } = setup();
    const result = await sendWebhook(app, {
      payload: issueCommentPayload(),
      event: null,
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ ok: false, error: "missing_event" });
  });
});

describe("dispatch to Ovis", () => {
  test("dispatches the job and returns 202", async () => {
    const { app, jobs } = setup();
    const result = await sendWebhook(app, { payload: issueCommentPayload() });
    expect(result.status).toBe(202);
    expect(result.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      deliveryId: "delivery-1",
      event: "issue_comment",
      action: "created",
      repository: "octo/repo",
      installationId: 4242,
      sender: "alice",
      target: { type: "issue", number: 7 },
      trigger: "mention",
      issue: { title: "Fix the thing" },
      comment: {
        id: 1001,
        kind: "issue_comment",
        body: "@my-agent please fix this",
        author: "alice",
      },
      review: null,
    });
  });

  test("returns 503 when dispatch fails and allows a retry with the same delivery", async () => {
    let fail = true;
    const dispatched: AgentJob[] = [];
    const { app, logs } = setup({
      dispatch: async (job) => {
        if (fail) {
          throw new Error("workspace_not_found");
        }
        dispatched.push(job);
        return OK_RESULT;
      },
    });

    const failed = await sendWebhook(app, { payload: issueCommentPayload() });
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ ok: false, error: "agent_unavailable" });
    expect(logs.at(-1)).toMatchObject({
      decision: "error",
      reason: "agent_unavailable",
      detail: "workspace_not_found",
    });

    fail = false;
    const retried = await sendWebhook(app, { payload: issueCommentPayload() });
    expect(retried.status).toBe(202);
    expect(retried.body).toEqual({ ok: true, decision: "accepted" });
    expect(dispatched).toHaveLength(1);
  });
});

describe("per-PR lock", () => {
  test("returns busy for a second job on the same PR while the lock is held", async () => {
    const { app, jobs } = setup();
    const first = await sendWebhook(app, {
      payload: issueCommentPayload(),
      delivery: "delivery-1",
    });
    expect(first.body).toEqual({ ok: true, decision: "accepted" });

    const second = await sendWebhook(app, {
      payload: issueCommentPayload({ commentId: 1002 }),
      delivery: "delivery-2",
    });
    expect(second.status).toBe(202);
    expect(second.body).toEqual({ ok: true, decision: "busy", reason: "job_in_progress" });
    expect(jobs).toHaveLength(1);
  });

  test("accepts a new job after the lock TTL expires", async () => {
    const { app, jobs, advance, config } = setup();
    await sendWebhook(app, { payload: issueCommentPayload(), delivery: "delivery-1" });
    advance(config.lockTtlSeconds * 1000 + 1);

    const result = await sendWebhook(app, {
      payload: issueCommentPayload({ commentId: 1002 }),
      delivery: "delivery-2",
    });
    expect(result.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(2);
  });

  test("releases the lock when dispatch fails", async () => {
    let failFirst = true;
    const { app } = setup({
      dispatch: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("dispatch_failed");
        }
        return OK_RESULT;
      },
    });

    const failed = await sendWebhook(app, { payload: issueCommentPayload(), delivery: "d-1" });
    expect(failed.status).toBe(503);

    const next = await sendWebhook(app, {
      payload: issueCommentPayload({ commentId: 1002 }),
      delivery: "d-2",
    });
    expect(next.body).toEqual({ ok: true, decision: "accepted" });
  });

  test("does not lock when the TTL is zero", async () => {
    const { app, jobs } = setup({ config: { lockTtlSeconds: 0 } });
    await sendWebhook(app, { payload: issueCommentPayload(), delivery: "d-1" });
    const second = await sendWebhook(app, {
      payload: issueCommentPayload({ commentId: 1002 }),
      delivery: "d-2",
    });
    expect(second.body).toEqual({ ok: true, decision: "accepted" });
    expect(jobs).toHaveLength(2);
  });
});

describe("body limit", () => {
  test("returns 413 when the body is larger than the limit", async () => {
    const { app, jobs } = setup({ config: { maxBodyBytes: 200 } });
    const result = await sendWebhook(app, { payload: issueCommentPayload() });
    expect(result.status).toBe(413);
    expect(result.body).toEqual({ ok: false, error: "payload_too_large" });
    expect(jobs).toHaveLength(0);
  });

  test("returns 400 for an empty body", async () => {
    const { app } = setup();
    const result = await sendWebhook(app, { body: "", signature: signBody("") });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ ok: false, error: "missing_body" });
  });
});

describe("logs", () => {
  test("do not contain the webhook secret, signature, or Ovis token", async () => {
    const { app, logs } = setup();
    const payload = issueCommentPayload();
    const body = JSON.stringify(payload);
    const signature = signBody(body);
    await sendWebhook(app, { body, signature, payload: undefined });

    const text = JSON.stringify(logs);
    expect(logs.length).toBeGreaterThan(0);
    expect(text).not.toContain(TEST_WEBHOOK_SECRET);
    expect(text).not.toContain(TEST_OVIS_TOKEN);
    expect(text).not.toContain(signature);
    expect(text).not.toContain(signature.slice("sha256=".length));
    expect(text).not.toContain("Bearer");
  });
});
