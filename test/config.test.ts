import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../src/config";

function validEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    GITHUB_WEBHOOK_SECRET: "webhook-secret",
    OVIS_URL: "https://ovis.example.com",
    OVIS_TOKEN: "ovis-token",
    OVIS_AGENT: "claude",
    AGENT_BOT_LOGINS: "slop-agent[bot]",
    WEBHOOK_ALLOWED_REPOS: "octo/repo",
    WEBHOOK_ALLOWED_SENDERS: "alice",
    ...overrides,
  };
}

function configError(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    return error instanceof ConfigError ? error.message : String(error);
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig", () => {
  test("parses a valid environment and defaults", () => {
    const config = loadConfig(validEnv());
    expect(config.githubWebhookSecret).toBe("webhook-secret");
    expect(config.ovisUrl).toBe("https://ovis.example.com");
    expect(config.ovisToken).toBe("ovis-token");
    expect(config.ovisDeviceToken).toBeNull();
    expect(config.ovisMachineId).toBe("local");
    expect(config.ovisAgent).toBe("claude");
    expect(config.ovisPromptSuffix).toBe("");
    expect(config.ovisTimeoutMs).toBe(8_000);
    expect(config.agentBotLogins).toEqual(["slop-agent[bot]"]);
    expect(config.agentMention).toBe("@my-agent");
    expect(config.allowedRepos).toEqual(["octo/repo"]);
    expect(config.allowedSenders).toEqual(["alice"]);
    expect(config.dbPath).toBe("./data/webhook.sqlite");
    expect(config.maxBodyBytes).toBe(2 * 1024 * 1024);
    expect(config.lockTtlSeconds).toBe(900);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3_000);
  });

  test("normalizes lists, mention, agent and numbers", () => {
    const config = loadConfig(
      validEnv({
        AGENT_BOT_LOGINS: " Slop-Agent[BOT] , my-agent ",
        WEBHOOK_ALLOWED_REPOS: "Octo/Repo, OTHER/*",
        WEBHOOK_ALLOWED_SENDERS: "Alice, BOB",
        AGENT_MENTION: "my-bot",
        OVIS_AGENT: "Codex",
        OVIS_MACHINE_ID: "vps-1",
        OVIS_PROMPT_SUFFIX: "Open a PR.",
        WEBHOOK_MAX_BODY_BYTES: "1024",
        OVIS_TIMEOUT_MS: "2500",
        WEBHOOK_LOCK_TTL_SECONDS: "0",
        HOST: "127.0.0.1",
        PORT: "8080",
        WEBHOOK_DB_PATH: "/tmp/webhook.sqlite",
      }),
    );
    expect(config.agentBotLogins).toEqual(["slop-agent[bot]", "my-agent"]);
    expect(config.allowedRepos).toEqual(["octo/repo", "other/*"]);
    expect(config.allowedSenders).toEqual(["alice", "bob"]);
    expect(config.agentMention).toBe("@my-bot");
    expect(config.ovisAgent).toBe("codex");
    expect(config.ovisMachineId).toBe("vps-1");
    expect(config.ovisPromptSuffix).toBe("Open a PR.");
    expect(config.maxBodyBytes).toBe(1024);
    expect(config.ovisTimeoutMs).toBe(2_500);
    expect(config.lockTtlSeconds).toBe(0);
    expect(config.port).toBe(8_080);
    expect(config.dbPath).toBe("/tmp/webhook.sqlite");
  });

  test("accepts a device token alone", () => {
    const config = loadConfig(validEnv({ OVIS_TOKEN: undefined, OVIS_DEVICE_TOKEN: "device-token" }));
    expect(config.ovisToken).toBeNull();
    expect(config.ovisDeviceToken).toBe("device-token");
  });

  test("names all missing required variables", () => {
    const message = configError({});
    for (const name of [
      "GITHUB_WEBHOOK_SECRET",
      "OVIS_URL",
      "OVIS_TOKEN or OVIS_DEVICE_TOKEN",
      "OVIS_AGENT",
      "AGENT_BOT_LOGINS",
      "WEBHOOK_ALLOWED_REPOS",
      "WEBHOOK_ALLOWED_SENDERS",
    ]) {
      expect(message).toContain(name);
    }
  });

  test("rejects both OVIS_TOKEN and OVIS_DEVICE_TOKEN", () => {
    expect(configError(validEnv({ OVIS_DEVICE_TOKEN: "device-token" }))).toContain(
      "Set only one of OVIS_TOKEN or OVIS_DEVICE_TOKEN",
    );
  });

  test("validates OVIS_URL", () => {
    expect(configError(validEnv({ OVIS_URL: "not a url" }))).toContain("OVIS_URL");
    expect(configError(validEnv({ OVIS_URL: "ftp://ovis.example.com" }))).toContain("OVIS_URL");
    expect(configError(validEnv({ OVIS_URL: "http://ovis.example.com" }))).toContain("https");
    expect(configError(validEnv({ OVIS_URL: "https://u:p@ovis.example.com" }))).toContain(
      "credentials",
    );
    expect(() => loadConfig(validEnv({ OVIS_URL: "http://127.0.0.1:7317" }))).not.toThrow();
    expect(() => loadConfig(validEnv({ OVIS_URL: "http://localhost:7317" }))).not.toThrow();
  });

  test("validates OVIS_AGENT and OVIS_MACHINE_ID", () => {
    expect(configError(validEnv({ OVIS_AGENT: "not-an-agent" }))).toContain(
      "OVIS_AGENT must be one of",
    );
    expect(configError(validEnv({ OVIS_MACHINE_ID: "a/b" }))).toContain("OVIS_MACHINE_ID");
    expect(configError(validEnv({ OVIS_MACHINE_ID: ".." }))).toContain("OVIS_MACHINE_ID");
  });

  test("rejects invalid repo patterns", () => {
    expect(() => loadConfig(validEnv({ WEBHOOK_ALLOWED_REPOS: "no-slash" }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ WEBHOOK_ALLOWED_REPOS: "" }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ WEBHOOK_ALLOWED_REPOS: "*" }))).not.toThrow();
  });

  test("rejects invalid numbers and out-of-range values", () => {
    expect(() => loadConfig(validEnv({ PORT: "abc" }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ PORT: "70000" }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ OVIS_TIMEOUT_MS: "10" }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ WEBHOOK_LOCK_TTL_SECONDS: "-1" }))).toThrow(ConfigError);
  });
});
