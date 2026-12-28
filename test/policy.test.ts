import { describe, expect, test } from "bun:test";
import { evaluateWebhook, isRepoAllowed, mentionsAgent } from "../src/policy";
import { issueCommentPayload, testConfig } from "./helpers";

describe("mentionsAgent", () => {
  const mention = "@my-agent";

  test("matches a plain mention", () => {
    expect(mentionsAgent("@my-agent please help", mention)).toBe(true);
    expect(mentionsAgent("hi @my-agent", mention)).toBe(true);
    expect(mentionsAgent("hi @MY-AGENT", mention)).toBe(true);
  });

  test("does not match part of a longer name or an email address", () => {
    expect(mentionsAgent("@my-agent2 please", mention)).toBe(false);
    expect(mentionsAgent("foo@my-agent.com", mention)).toBe(false);
    expect(mentionsAgent("my-agent please", mention)).toBe(false);
  });
});

describe("isRepoAllowed", () => {
  test("matches exact names, wildcards and owner wildcard", () => {
    expect(isRepoAllowed(["octo/repo"], "Octo/Repo")).toBe(true);
    expect(isRepoAllowed(["octo/repo"], "octo/other")).toBe(false);
    expect(isRepoAllowed(["octo/*"], "octo/other")).toBe(true);
    expect(isRepoAllowed(["*/repo"], "someone/repo")).toBe(true);
    expect(isRepoAllowed(["*"], "anyone/anything")).toBe(true);
    expect(isRepoAllowed([], "octo/repo")).toBe(false);
  });
});

describe("evaluateWebhook", () => {
  const config = testConfig();

  test("accepts a mention comment and builds a job", () => {
    const outcome = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload(),
    });
    expect(outcome.kind).toBe("job");
    if (outcome.kind !== "job") {
      return;
    }
    expect(outcome.job).toMatchObject({
      deliveryId: "d1",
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
        url: "https://github.com/octo/repo/issues/7#issuecomment-1001",
      },
      review: null,
    });
  });

  test("marks issue comments on pull requests as pull_request targets", () => {
    const outcome = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ isPullRequest: true }),
    });
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.job.target).toEqual({ type: "pull_request", number: 7 });
    }
  });

  test("ignores edits and unknown events", () => {
    const edited = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ action: "edited" }),
    });
    expect(edited).toMatchObject({ kind: "ignore", reason: "action_not_allowed" });

    const push = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "push",
      payload: { repository: { full_name: "octo/repo" } },
    });
    expect(push).toMatchObject({ kind: "ignore", reason: "unsupported_event" });
  });

  test("rejects bot and agent senders before the allowlist", () => {
    const bot = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ sender: { login: "alice", type: "Bot" } }),
    });
    expect(bot).toMatchObject({ kind: "ignore", reason: "bot_sender" });

    const agent = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ sender: { login: "slop-agent[bot]", type: "User" } }),
    });
    expect(agent).toMatchObject({ kind: "ignore", reason: "agent_sender" });

    const stranger = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ sender: { login: "mallory", type: "User" } }),
    });
    expect(stranger).toMatchObject({ kind: "ignore", reason: "sender_not_allowed" });
  });

  test("triggers without a mention when the agent authored the issue", () => {
    const outcome = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({
        issueAuthor: "slop-agent[bot]",
        commentBody: "looks wrong to me",
      }),
    });
    expect(outcome.kind).toBe("job");
    if (outcome.kind === "job") {
      expect(outcome.job.trigger).toBe("agent_author");
    }
  });

  test("ignores a comment that has no mention and a human author", () => {
    const outcome = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: issueCommentPayload({ commentBody: "just a note" }),
    });
    expect(outcome).toMatchObject({ kind: "ignore", reason: "trigger_not_matched" });
  });

  test("rejects a payload without a repository", () => {
    const outcome = evaluateWebhook(config, {
      deliveryId: "d1",
      event: "issue_comment",
      payload: { action: "created" },
    });
    expect(outcome).toMatchObject({ kind: "bad_request", error: "invalid_payload" });
  });
});
