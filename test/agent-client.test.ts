import { describe, expect, test } from "bun:test";
import {
  AgentDispatchError,
  MAX_PROMPT_CHARS,
  buildPrompt,
  createOvisClient,
  dispatchJob,
  findRepoWorkspace,
  sanitizePrompt,
  type OvisDispatchClient,
  type OvisSpawnOptions,
  type OvisSpawnResult,
  type OvisWorkspace,
} from "../src/agent-client";
import type { AgentJob } from "../src/job";
import { testConfig } from "./helpers";

function testJob(overrides: Partial<AgentJob> = {}): AgentJob {
  return {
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
    ...overrides,
  };
}

function fakeClient(options: {
  workspaces?: OvisWorkspace[];
  spawnResult?: OvisSpawnResult;
  spawnError?: unknown;
  listError?: unknown;
  onSpawn?: (input: OvisSpawnOptions) => void;
  onList?: () => void;
}): OvisDispatchClient {
  return {
    workspaces: {
      async list() {
        options.onList?.();
        if (options.listError !== undefined) {
          throw options.listError;
        }
        return options.workspaces ?? [];
      },
    },
    sessions: {
      async spawn(input) {
        options.onSpawn?.(input);
        if (options.spawnError !== undefined) {
          throw options.spawnError;
        }
        return (
          options.spawnResult ?? {
            workspaceId: input.workspaceId,
            paneId: "w1:p1",
            terminalId: "term-1",
            receipt: { ok: true },
          }
        );
      },
    },
  };
}

describe("findRepoWorkspace", () => {
  const workspaces: OvisWorkspace[] = [
    { workspace_id: "ws-other", label: "scratch", worktree: null },
    {
      workspace_id: "ws-main",
      label: "repo",
      worktree: { repo_name: "repo", is_linked_worktree: false },
    },
    {
      workspace_id: "ws-linked",
      label: "repo (fix)",
      worktree: { repo_name: "repo", is_linked_worktree: true },
    },
    { workspace_id: "ws-label", label: "other/project", worktree: null },
  ];

  test("matches the repo name and prefers the main worktree", () => {
    expect(findRepoWorkspace(workspaces, "octo/repo")?.workspace_id).toBe("ws-main");
    expect(findRepoWorkspace(workspaces, "Octo/Repo")?.workspace_id).toBe("ws-main");
  });

  test("matches a label with owner/repo or repo name", () => {
    expect(findRepoWorkspace(workspaces, "other/project")?.workspace_id).toBe("ws-label");
    expect(findRepoWorkspace(workspaces, "octo/scratch")?.workspace_id).toBe("ws-other");
  });

  test("returns null when no workspace matches or the repository is malformed", () => {
    expect(findRepoWorkspace(workspaces, "octo/unknown")).toBeNull();
    expect(findRepoWorkspace(workspaces, "noslash")).toBeNull();
  });
});

describe("buildPrompt and sanitizePrompt", () => {
  test("includes repository, target, title, comment and link", () => {
    const prompt = buildPrompt(testJob(), "");
    expect(prompt).toContain("octo/repo");
    expect(prompt).toContain("issue #7");
    expect(prompt).toContain("Title: Fix the thing");
    expect(prompt).toContain("Comment by @alice:");
    expect(prompt).toContain("@my-agent please fix this");
    expect(prompt).toContain("https://github.com/octo/repo/issues/7#issuecomment-1001");
  });

  test("includes the suffix when set and handles a review without a comment", () => {
    const prompt = buildPrompt(
      testJob({
        event: "pull_request_review",
        target: { type: "pull_request", number: 12 },
        comment: null,
        review: { id: 3003, body: "looks good", author: "bob", url: null },
      }),
      "Push to agent/12 and open a PR.",
    );
    expect(prompt).toContain("pull request #12");
    expect(prompt).toContain("Review by @bob:");
    expect(prompt).toContain("Push to agent/12 and open a PR.");
    expect(prompt).not.toContain("Comment by");
  });

  test("removes terminal control characters and normalizes line endings", () => {
    const cleaned = sanitizePrompt("hello\u0007\r\nworld\u001b[31m\u009b");
    expect(cleaned).toBe("hello\nworld[31m");
    expect(cleaned).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u);
  });

  test("truncates to the host limit", () => {
    const long = "a".repeat(MAX_PROMPT_CHARS + 500);
    expect(sanitizePrompt(long).length).toBe(MAX_PROMPT_CHARS);
  });
});

describe("dispatchJob", () => {
  test("finds the repo workspace and spawns an agent with the prompt", async () => {
    const config = testConfig({ ovisAgent: "claude", ovisPromptSuffix: "Follow AGENTS.md." });
    const spawned: OvisSpawnOptions[] = [];
    const client = fakeClient({
      workspaces: [
        {
          workspace_id: "ws-repo",
          label: "repo",
          worktree: { repo_name: "repo", is_linked_worktree: false },
        },
      ],
      onSpawn: (input) => {
        spawned.push(input);
      },
    });

    const result = await dispatchJob(testJob(), config, { createClient: () => client });

    expect(result).toEqual({ workspaceId: "ws-repo", paneId: "w1:p1", terminalId: "term-1" });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      workspaceId: "ws-repo",
      agent: "claude",
      label: "#7 octo/repo",
    });
    expect(spawned[0]?.prompt).toContain("@my-agent please fix this");
    expect(spawned[0]?.prompt).toContain("Follow AGENTS.md.");
    expect(spawned[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("builds a real SDK client from the config", () => {
    const client = createOvisClient(testConfig({ ovisMachineId: "vps-1" }));
    expect(typeof client.workspaces.list).toBe("function");
    expect(typeof client.sessions.spawn).toBe("function");

    const device = createOvisClient(testConfig({ ovisToken: null, ovisDeviceToken: "dev-token" }));
    expect(typeof device.sessions.spawn).toBe("function");
  });

  test("fails with workspace_not_found when no workspace matches the repo", async () => {
    const config = testConfig();
    const client = fakeClient({ workspaces: [{ workspace_id: "ws-x", label: "scratch" }] });
    await expect(dispatchJob(testJob(), config, { createClient: () => client })).rejects.toThrow(
      "workspace_not_found",
    );
  });

  test("fails when the host returns a spawn reason", async () => {
    const config = testConfig();
    const client = fakeClient({
      workspaces: [{ workspace_id: "ws-repo", label: "octo/repo" }],
      spawnResult: {
        workspaceId: "ws-repo",
        paneId: "w1:p1",
        terminalId: "term-1",
        reason: "task_target_unconfirmed",
      },
    });
    let caught: unknown;
    try {
      await dispatchJob(testJob(), config, { createClient: () => client });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentDispatchError);
    expect((caught as Error).message).toBe("task_target_unconfirmed");
  });

  test("fails when the send is not confirmed", async () => {
    const config = testConfig();
    const client = fakeClient({
      workspaces: [{ workspace_id: "ws-repo", label: "octo/repo" }],
      spawnResult: { workspaceId: "ws-repo", paneId: "w1:p1", terminalId: "term-1" },
    });
    await expect(dispatchJob(testJob(), config, { createClient: () => client })).rejects.toThrow(
      "send_unconfirmed",
    );
  });

  test("maps a host error code to an AgentDispatchError", async () => {
    const config = testConfig();
    const client = fakeClient({
      workspaces: [{ workspace_id: "ws-repo", label: "octo/repo" }],
      spawnError: Object.assign(new Error("refused"), { code: "agent_only_unsupported" }),
    });
    await expect(dispatchJob(testJob(), config, { createClient: () => client })).rejects.toThrow(
      "agent_only_unsupported",
    );
  });

  test("maps a workspace list failure", async () => {
    const config = testConfig();
    const client = fakeClient({
      listError: Object.assign(new Error("unauthorized"), { code: "unauthorized" }),
    });
    await expect(dispatchJob(testJob(), config, { createClient: () => client })).rejects.toThrow(
      "unauthorized",
    );
  });
});
