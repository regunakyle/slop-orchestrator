import { createNativeClient } from "@ovis/sdk/core";
import type { Config } from "./config";
import type { AgentJob } from "./job";

export class AgentDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentDispatchError";
  }
}

export type OvisWorkspace = {
  workspace_id: string;
  label: string;
  worktree?: { repo_name?: string; is_linked_worktree?: boolean } | null;
};

export type OvisSpawnOptions = {
  workspaceId: string;
  agent: string;
  prompt?: string;
  label?: string;
  signal?: AbortSignal;
};

export type OvisSpawnResult = {
  workspaceId: string;
  paneId: string;
  terminalId: string;
  reason?: string;
  receipt?: { ok: true };
};

export type OvisDispatchClient = {
  workspaces: {
    list(options?: { passive?: boolean; signal?: AbortSignal }): Promise<OvisWorkspace[]>;
  };
  sessions: {
    spawn(options: OvisSpawnOptions): Promise<OvisSpawnResult>;
  };
};

export type DispatchDeps = {
  createClient?: (config: Config) => OvisDispatchClient;
};

export type DispatchResult = {
  workspaceId: string;
  paneId: string;
  terminalId: string;
};

/** Same limit the host checks for a session prompt (MAX_FIRST_MESSAGE_CHARS). */
export const MAX_PROMPT_CHARS = 20_000;

const PROMPT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

export function createOvisClient(config: Config): OvisDispatchClient {
  const auth =
    config.ovisToken !== null
      ? { token: config.ovisToken }
      : { deviceToken: config.ovisDeviceToken ?? undefined };
  const client = createNativeClient(
    { url: config.ovisUrl, client: "slop-orchestrator", ...auth },
    config.ovisMachineId,
  );
  return client as unknown as OvisDispatchClient;
}

export function findRepoWorkspace(
  workspaces: readonly OvisWorkspace[],
  repository: string,
): OvisWorkspace | null {
  const [owner, ...rest] = repository.toLowerCase().split("/");
  if (owner === undefined || rest.length === 0) {
    return null;
  }
  const repoName = rest.join("/");
  const fullName = repository.toLowerCase();

  const byRepo = workspaces.filter(
    (workspace) => (workspace.worktree?.repo_name ?? "").toLowerCase() === repoName,
  );
  const byLabel = workspaces.filter((workspace) => {
    const label = workspace.label.trim().toLowerCase();
    return label === fullName || label === repoName;
  });

  const candidates = byRepo.length > 0 ? byRepo : byLabel;
  if (candidates.length === 0) {
    return null;
  }
  const main = candidates.find((workspace) => workspace.worktree?.is_linked_worktree !== true);
  return main ?? candidates[0] ?? null;
}

export function sanitizePrompt(text: string): string {
  const cleaned = text.replace(/\r\n?/g, "\n").replace(PROMPT_CONTROLS, "").trim();
  if (cleaned.length <= MAX_PROMPT_CHARS) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_PROMPT_CHARS).trimEnd();
}

export function buildPrompt(job: AgentJob, suffix: string): string {
  const lines: string[] = [];
  const targetKind = job.target.type === "pull_request" ? "pull request" : "issue";
  lines.push(`You have a new GitHub request on ${job.repository}.`);
  lines.push(`Target: ${targetKind} #${job.target.number}.`);
  if (job.issue?.title) {
    lines.push(`Title: ${job.issue.title}`);
  }
  if (job.comment) {
    lines.push(`Comment by @${job.comment.author ?? job.sender}:`);
    lines.push(job.comment.body);
    if (job.comment.url) {
      lines.push(`Link: ${job.comment.url}`);
    }
  }
  if (job.review) {
    lines.push(`Review by @${job.review.author ?? job.sender}:`);
    lines.push(job.review.body);
    if (job.review.url) {
      lines.push(`Link: ${job.review.url}`);
    }
  }
  if (suffix !== "") {
    lines.push(suffix);
  }
  return sanitizePrompt(lines.join("\n"));
}

function dispatchError(error: unknown): AgentDispatchError {
  if (error instanceof AgentDispatchError) {
    return error;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      return new AgentDispatchError(code);
    }
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return new AgentDispatchError("timeout");
  }
  return new AgentDispatchError("dispatch_failed");
}

export async function dispatchJob(
  job: AgentJob,
  config: Config,
  deps: DispatchDeps = {},
): Promise<DispatchResult> {
  const prompt = buildPrompt(job, config.ovisPromptSuffix);
  if (prompt === "") {
    throw new AgentDispatchError("prompt_empty");
  }

  const createClient = deps.createClient ?? createOvisClient;
  const client = createClient(config);
  const signal = AbortSignal.timeout(config.ovisTimeoutMs);

  let workspaces: OvisWorkspace[];
  try {
    workspaces = await client.workspaces.list({ signal });
  } catch (error) {
    throw dispatchError(error);
  }

  const workspace = findRepoWorkspace(workspaces, job.repository);
  if (workspace === null) {
    throw new AgentDispatchError("workspace_not_found");
  }

  let spawned: OvisSpawnResult;
  try {
    spawned = await client.sessions.spawn({
      workspaceId: workspace.workspace_id,
      agent: config.ovisAgent,
      prompt,
      label: `#${job.target.number} ${job.repository}`,
      signal,
    });
  } catch (error) {
    throw dispatchError(error);
  }

  if (spawned.reason !== undefined && spawned.reason !== "") {
    throw new AgentDispatchError(spawned.reason);
  }
  if (spawned.receipt?.ok !== true) {
    throw new AgentDispatchError("send_unconfirmed");
  }

  return {
    workspaceId: spawned.workspaceId,
    paneId: spawned.paneId,
    terminalId: spawned.terminalId,
  };
}
