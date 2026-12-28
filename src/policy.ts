import type { Config } from "./config";
import type { AgentJob } from "./job";
import { eventSchemaKey, validateEventPayload } from "./validation";

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const SUPPORTED_ACTIONS: Record<string, string[]> = {
  issue_comment: ["created"],
  pull_request_review_comment: ["created"],
  pull_request_review: ["submitted"],
  issues: ["opened"],
};

export type PolicyOutcome =
  | { kind: "job"; job: AgentJob }
  | { kind: "ignore"; reason: string; repository: string | null; sender: string | null }
  | { kind: "bad_request"; error: string };

type TargetData = {
  targetType: "issue" | "pull_request";
  number: number;
  text: string;
  authorLogin: string | null;
  issueTitle: string | null;
  comment: AgentJob["comment"];
  review: AgentJob["review"];
};

function getObject(obj: JsonObject, key: string): JsonObject | null {
  const value = obj[key];
  return isJsonObject(value) ? value : null;
}

function getString(obj: JsonObject, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" ? value : null;
}

function getNumber(obj: JsonObject, key: string): number | null {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function loginOf(obj: JsonObject): string | null {
  const user = getObject(obj, "user");
  return user === null ? null : getString(user, "login");
}

export function isRepoAllowed(patterns: string[], fullName: string): boolean {
  const name = fullName.toLowerCase();
  const [actualOwner, actualRepo] = name.split("/");
  return patterns.some((pattern) => {
    if (pattern === "*") {
      return true;
    }
    const [owner, repo] = pattern.split("/");
    return (
      (owner === "*" || owner === actualOwner) && (repo === "*" || repo === actualRepo)
    );
  });
}

export function mentionsAgent(text: string, mention: string): boolean {
  if (text === "") {
    return false;
  }
  const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameChar = "A-Za-z0-9_-";
  return new RegExp(`(?:^|[^${nameChar}])${escaped}(?![${nameChar}])`, "i").test(text);
}

function extractTarget(event: string, payload: JsonObject): TargetData | null {
  if (event === "issue_comment") {
    const issue = getObject(payload, "issue");
    const comment = getObject(payload, "comment");
    if (issue === null || comment === null) {
      return null;
    }
    const number = getNumber(issue, "number");
    const id = getNumber(comment, "id");
    const body = getString(comment, "body");
    if (number === null || id === null || body === null) {
      return null;
    }
    return {
      targetType: getObject(issue, "pull_request") === null ? "issue" : "pull_request",
      number,
      text: body,
      authorLogin: loginOf(issue),
      issueTitle: getString(issue, "title"),
      comment: {
        id,
        kind: "issue_comment",
        body,
        author: loginOf(comment),
        url: getString(comment, "html_url"),
      },
      review: null,
    };
  }

  if (event === "pull_request_review_comment") {
    const pullRequest = getObject(payload, "pull_request");
    const comment = getObject(payload, "comment");
    if (pullRequest === null || comment === null) {
      return null;
    }
    const number = getNumber(pullRequest, "number");
    const id = getNumber(comment, "id");
    const body = getString(comment, "body");
    if (number === null || id === null || body === null) {
      return null;
    }
    return {
      targetType: "pull_request",
      number,
      text: body,
      authorLogin: loginOf(pullRequest),
      issueTitle: getString(pullRequest, "title"),
      comment: {
        id,
        kind: "review_comment",
        body,
        author: loginOf(comment),
        url: getString(comment, "html_url"),
      },
      review: null,
    };
  }

  if (event === "pull_request_review") {
    const pullRequest = getObject(payload, "pull_request");
    const review = getObject(payload, "review");
    if (pullRequest === null || review === null) {
      return null;
    }
    const number = getNumber(pullRequest, "number");
    const id = getNumber(review, "id");
    if (number === null || id === null) {
      return null;
    }
    const body = getString(review, "body") ?? "";
    return {
      targetType: "pull_request",
      number,
      text: body,
      authorLogin: loginOf(pullRequest),
      issueTitle: getString(pullRequest, "title"),
      comment: null,
      review: {
        id,
        body,
        author: loginOf(review),
        url: getString(review, "html_url"),
      },
    };
  }

  if (event === "issues") {
    const issue = getObject(payload, "issue");
    if (issue === null) {
      return null;
    }
    const number = getNumber(issue, "number");
    if (number === null) {
      return null;
    }
    return {
      targetType: "issue",
      number,
      text: getString(issue, "body") ?? "",
      authorLogin: loginOf(issue),
      issueTitle: getString(issue, "title"),
      comment: null,
      review: null,
    };
  }

  return null;
}

export function evaluateWebhook(
  config: Config,
  input: { deliveryId: string; event: string; payload: JsonObject },
): PolicyOutcome {
  const { deliveryId, event, payload } = input;

  const actions = SUPPORTED_ACTIONS[event];
  if (actions === undefined) {
    return { kind: "ignore", reason: "unsupported_event", repository: null, sender: null };
  }

  const action = getString(payload, "action");
  if (action === null) {
    return { kind: "ignore", reason: "missing_action", repository: null, sender: null };
  }
  if (!actions.includes(action)) {
    return { kind: "ignore", reason: "action_not_allowed", repository: null, sender: null };
  }

  const schemaKey = eventSchemaKey(event, action);
  if (schemaKey === null || !validateEventPayload(schemaKey, payload)) {
    return { kind: "bad_request", error: "invalid_payload" };
  }

  const repositoryObject = getObject(payload, "repository");
  const repository = repositoryObject === null ? null : getString(repositoryObject, "full_name");
  if (repository === null) {
    return { kind: "bad_request", error: "invalid_payload" };
  }
  if (!isRepoAllowed(config.allowedRepos, repository)) {
    return { kind: "ignore", reason: "repo_not_allowed", repository, sender: null };
  }

  const senderObject = getObject(payload, "sender");
  const sender = senderObject === null ? null : getString(senderObject, "login");
  const senderType = senderObject === null ? null : getString(senderObject, "type");
  if (sender === null || senderType === null) {
    return { kind: "bad_request", error: "invalid_payload" };
  }

  const senderKey = sender.toLowerCase();
  if (senderType !== "User") {
    return { kind: "ignore", reason: "bot_sender", repository, sender };
  }
  if (config.agentBotLogins.includes(senderKey)) {
    return { kind: "ignore", reason: "agent_sender", repository, sender };
  }
  if (!config.allowedSenders.includes(senderKey)) {
    return { kind: "ignore", reason: "sender_not_allowed", repository, sender };
  }

  const target = extractTarget(event, payload);
  if (target === null) {
    return { kind: "bad_request", error: "invalid_payload" };
  }

  let trigger: AgentJob["trigger"] | null = null;
  if (mentionsAgent(target.text, config.agentMention)) {
    trigger = "mention";
  } else if (
    target.authorLogin !== null &&
    config.agentBotLogins.includes(target.authorLogin.toLowerCase())
  ) {
    trigger = "agent_author";
  }
  if (trigger === null) {
    return { kind: "ignore", reason: "trigger_not_matched", repository, sender };
  }

  const installation = getObject(payload, "installation");
  const installationId = installation === null ? null : getNumber(installation, "id");

  return {
    kind: "job",
    job: {
      deliveryId,
      event,
      action,
      repository,
      installationId,
      sender,
      target: { type: target.targetType, number: target.number },
      trigger,
      issue: target.issueTitle === null ? null : { title: target.issueTitle },
      comment: target.comment,
      review: target.review,
    },
  };
}
