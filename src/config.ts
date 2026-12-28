export const OVIS_AGENTS = ["codex", "claude", "agy", "pi"] as const;

export type Config = {
  githubWebhookSecret: string;
  ovisUrl: string;
  ovisToken: string | null;
  ovisDeviceToken: string | null;
  ovisMachineId: string;
  ovisAgent: string;
  ovisPromptSuffix: string;
  ovisTimeoutMs: number;
  agentBotLogins: string[];
  agentMention: string;
  allowedRepos: string[];
  allowedSenders: string[];
  dbPath: string;
  maxBodyBytes: number;
  lockTtlSeconds: number;
  host: string;
  port: number;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

const DEFAULT_MENTION = "@my-agent";
const DEFAULT_DB_PATH = "./data/webhook.sqlite";
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOCK_TTL_SECONDS = 900;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const DEFAULT_MACHINE_ID = "local";
const DEFAULT_OVIS_TIMEOUT_MS = 8_000;

const REPO_PATTERN = /^(?:\*|(?:[a-z0-9-]+|\*)\/(?:[a-z0-9._-]+|\*))$/;
const LOGIN_PATTERN = /^[a-z0-9-]+(?:\[bot\])?$/;
const MACHINE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function readRequired(env: Env, name: string, errors: string[]): string {
  const value = (env[name] ?? "").trim();
  if (value === "") {
    errors.push(`${name} is required`);
    return "";
  }
  return value;
}

function readOptional(env: Env, name: string): string | null {
  const value = (env[name] ?? "").trim();
  return value === "" ? null : value;
}

function readList(
  env: Env,
  name: string,
  errors: string[],
  pattern: RegExp,
): string[] {
  const value = readRequired(env, name, errors);
  if (value === "") {
    return [];
  }
  const items = value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "");
  if (items.length === 0) {
    errors.push(`${name} must contain at least one entry`);
    return [];
  }
  for (const item of items) {
    if (!pattern.test(item)) {
      errors.push(`${name} has an invalid entry: ${item}`);
    }
  }
  return items;
}

function readInt(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  errors: string[],
): number {
  const raw = (env[name] ?? "").trim();
  if (raw === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    errors.push(`${name} must be a whole number`);
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (value < min || value > max) {
    errors.push(`${name} must be between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

function readOvisUrl(env: Env, errors: string[]): string {
  const value = readRequired(env, "OVIS_URL", errors);
  if (value === "") {
    return "";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    errors.push("OVIS_URL must be a valid URL");
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    errors.push("OVIS_URL must use http or https");
    return "";
  }
  if (url.username !== "" || url.password !== "") {
    errors.push("OVIS_URL must not contain credentials");
    return "";
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    errors.push("OVIS_URL must use https (plain http is allowed only for loopback)");
    return "";
  }
  return value;
}

function readOvisAuth(
  env: Env,
  errors: string[],
): { ovisToken: string | null; ovisDeviceToken: string | null } {
  const ovisToken = readOptional(env, "OVIS_TOKEN");
  const ovisDeviceToken = readOptional(env, "OVIS_DEVICE_TOKEN");
  if (ovisToken !== null && ovisDeviceToken !== null) {
    errors.push("Set only one of OVIS_TOKEN or OVIS_DEVICE_TOKEN");
  } else if (ovisToken === null && ovisDeviceToken === null) {
    errors.push("Set one of OVIS_TOKEN or OVIS_DEVICE_TOKEN");
  }
  return { ovisToken, ovisDeviceToken };
}

function readMachineId(env: Env, errors: string[]): string {
  const value = (env.OVIS_MACHINE_ID ?? "").trim() || DEFAULT_MACHINE_ID;
  if (value === "." || value === ".." || !MACHINE_ID_PATTERN.test(value)) {
    errors.push(
      "OVIS_MACHINE_ID must be one path segment of 1-128 letters, digits, '.', '_' or '-'",
    );
    return DEFAULT_MACHINE_ID;
  }
  return value;
}

function readAgent(env: Env, errors: string[]): string {
  const value = readRequired(env, "OVIS_AGENT", errors).toLowerCase();
  if (value === "") {
    return "";
  }
  if (!(OVIS_AGENTS as readonly string[]).includes(value)) {
    errors.push(`OVIS_AGENT must be one of: ${OVIS_AGENTS.join(", ")}`);
    return "";
  }
  return value;
}

function readMention(env: Env): string {
  const raw = (env.AGENT_MENTION ?? "").trim().toLowerCase();
  if (raw === "") {
    return DEFAULT_MENTION;
  }
  return raw.startsWith("@") ? raw : `@${raw}`;
}

export function loadConfig(env: Env = process.env): Config {
  const errors: string[] = [];

  const githubWebhookSecret = readRequired(env, "GITHUB_WEBHOOK_SECRET", errors);
  const ovisUrl = readOvisUrl(env, errors);
  const { ovisToken, ovisDeviceToken } = readOvisAuth(env, errors);
  const ovisMachineId = readMachineId(env, errors);
  const ovisAgent = readAgent(env, errors);
  const ovisPromptSuffix = readOptional(env, "OVIS_PROMPT_SUFFIX") ?? "";
  const agentBotLogins = readList(env, "AGENT_BOT_LOGINS", errors, LOGIN_PATTERN);
  const allowedRepos = readList(env, "WEBHOOK_ALLOWED_REPOS", errors, REPO_PATTERN);
  const allowedSenders = readList(env, "WEBHOOK_ALLOWED_SENDERS", errors, LOGIN_PATTERN);

  const agentMention = readMention(env);
  const dbPath = (env.WEBHOOK_DB_PATH ?? "").trim() || DEFAULT_DB_PATH;
  const maxBodyBytes = readInt(
    env,
    "WEBHOOK_MAX_BODY_BYTES",
    DEFAULT_MAX_BODY_BYTES,
    1,
    16 * 1024 * 1024,
    errors,
  );
  const ovisTimeoutMs = readInt(
    env,
    "OVIS_TIMEOUT_MS",
    DEFAULT_OVIS_TIMEOUT_MS,
    500,
    120_000,
    errors,
  );
  const lockTtlSeconds = readInt(
    env,
    "WEBHOOK_LOCK_TTL_SECONDS",
    DEFAULT_LOCK_TTL_SECONDS,
    0,
    86_400,
    errors,
  );
  const host = (env.HOST ?? "").trim() || DEFAULT_HOST;
  const port = readInt(env, "PORT", DEFAULT_PORT, 1, 65_535, errors);

  if (errors.length > 0) {
    throw new ConfigError(`Invalid configuration: ${errors.join("; ")}`);
  }

  return {
    githubWebhookSecret,
    ovisUrl,
    ovisToken,
    ovisDeviceToken,
    ovisMachineId,
    ovisAgent,
    ovisPromptSuffix,
    ovisTimeoutMs,
    agentBotLogins,
    agentMention,
    allowedRepos,
    allowedSenders,
    dbPath,
    maxBodyBytes,
    lockTtlSeconds,
    host,
    port,
  };
}
