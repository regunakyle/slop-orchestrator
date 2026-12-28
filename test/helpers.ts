import { createHmac } from "node:crypto";
import type { DispatchResult } from "../src/agent-client";
import { createApp } from "../src/app";
import type { Config } from "../src/config";
import type { AgentJob } from "../src/job";
import type { DecisionLog } from "../src/logger";

export const TEST_WEBHOOK_SECRET = "test-webhook-secret-0123456789";
export const TEST_OVIS_TOKEN = "ovis-token-for-tests";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    githubWebhookSecret: TEST_WEBHOOK_SECRET,
    ovisUrl: "https://ovis.example.test",
    ovisToken: TEST_OVIS_TOKEN,
    ovisDeviceToken: null,
    ovisMachineId: "local",
    ovisAgent: "claude",
    ovisPromptSuffix: "",
    ovisTimeoutMs: 5_000,
    agentBotLogins: ["slop-agent[bot]", "my-agent"],
    agentMention: "@my-agent",
    allowedRepos: ["octo/repo"],
    allowedSenders: ["alice"],
    dbPath: ":memory:",
    maxBodyBytes: 2 * 1024 * 1024,
    lockTtlSeconds: 900,
    host: "127.0.0.1",
    port: 3_000,
    ...overrides,
  };
}

export function signBody(body: string, secret = TEST_WEBHOOK_SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

export type Harness = {
  app: ReturnType<typeof createApp>;
  config: Config;
  logs: DecisionLog[];
  jobs: AgentJob[];
  advance(ms: number): void;
};

export function setup(
  options: {
    config?: Partial<Config>;
    dispatch?: (job: AgentJob, config: Config) => Promise<DispatchResult>;
  } = {},
): Harness {
  const config = testConfig(options.config);
  const logs: DecisionLog[] = [];
  const jobs: AgentJob[] = [];
  let clock = 1_000_000;

  const dispatch =
    options.dispatch ??
    (async (job: AgentJob): Promise<DispatchResult> => {
      jobs.push(job);
      return { workspaceId: "ws-1", paneId: "w1:p1", terminalId: "term-1" };
    });

  const app = createApp({
    getConfig: () => config,
    dispatch,
    now: () => clock,
    log: (entry) => {
      logs.push(entry);
    },
  });

  return {
    app,
    config,
    logs,
    jobs,
    advance(ms) {
      clock += ms;
    },
  };
}

export type SendOptions = {
  payload?: unknown;
  body?: string;
  event?: string | null;
  delivery?: string | null;
  signature?: string | null;
  secret?: string;
};

export async function sendWebhook(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  options: SendOptions = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const body = options.body ?? JSON.stringify(options.payload ?? {});
  const headers = new Headers({ "content-type": "application/json" });
  if (options.event !== null) {
    headers.set("x-github-event", options.event ?? "issue_comment");
  }
  if (options.delivery !== null) {
    headers.set("x-github-delivery", options.delivery ?? "delivery-1");
  }
  const signature =
    options.signature === undefined
      ? signBody(body, options.secret ?? TEST_WEBHOOK_SECRET)
      : options.signature;
  if (signature !== null) {
    headers.set("x-hub-signature-256", signature);
  }
  const response = await app.request("/webhooks/github", { method: "POST", headers, body });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
    headers: response.headers,
  };
}

export {
  issueCommentPayload,
  issueOpenedPayload,
  reviewCommentPayload,
  reviewPayload,
} from "./fixtures";
export type { IssueCommentOptions, PullRequestOptions, SenderType } from "./fixtures";
