import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { defineHandler, defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import { dispatchJob, type DispatchResult } from "./agent-client";
import { ConfigError, loadConfig, type Config } from "./config";
import type { AgentJob } from "./job";
import { logDecision, type DecisionLog } from "./logger";
import { evaluateWebhook, isJsonObject } from "./policy";
import { verifySignature } from "./signature";
import { openStore, type Store } from "./store";

export type AppOptions = {
  getConfig: () => Config;
  openStore?: (path: string) => Store;
  dispatch?: (job: AgentJob, config: Config) => Promise<DispatchResult>;
  now?: () => number;
  log?: (entry: DecisionLog) => void;
};

type AppState = {
  config: Config;
  store: Store;
};

export function createApp(options: AppOptions): Hono {
  const open = options.openStore ?? openStore;
  const dispatch = options.dispatch ?? dispatchJob;
  const now = options.now ?? Date.now;
  const log = options.log ?? logDecision;

  let state: AppState | null = null;

  const getState = (): AppState => {
    if (state === null) {
      const config = options.getConfig();
      state = { config, store: open(config.dbPath) };
    }
    return state;
  };

  let limiter: ReturnType<typeof bodyLimit> | null = null;

  const limitBody = defineMiddleware(async (c, next) => {
    const { config } = getState();
    if (limiter === null) {
      limiter = bodyLimit({
        maxSize: config.maxBodyBytes,
        onError: (c) => {
          log({
            deliveryId: c.req.header("x-github-delivery") ?? null,
            event: c.req.header("x-github-event") ?? null,
            repository: null,
            sender: null,
            decision: "rejected",
            reason: "payload_too_large",
            status: 413,
          });
          return c.json({ ok: false, error: "payload_too_large" }, 413);
        },
      });
    }
    return limiter(c, next);
  });

  const app = new Hono();

  app.post(
    "/webhooks/github",
    defineHandler(limitBody, async (c) => {
      const { config, store } = getState();
      const deliveryId = c.req.header("x-github-delivery") ?? null;
      const event = c.req.header("x-github-event") ?? null;
      const signature = c.req.header("x-hub-signature-256") ?? null;

      const raw = new Uint8Array(await c.req.arrayBuffer());
      if (raw.byteLength === 0) {
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "missing_body",
          status: 400,
        });
        return c.json({ ok: false, error: "missing_body" }, 400);
      }

      if (!verifySignature(raw, signature, config.githubWebhookSecret)) {
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "invalid_signature",
          status: 401,
        });
        return c.json({ ok: false, error: "invalid_signature" }, 401);
      }

      if (deliveryId === null || deliveryId.trim() === "") {
        log({
          deliveryId: null,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "missing_delivery",
          status: 400,
        });
        return c.json({ ok: false, error: "missing_delivery" }, 400);
      }

      const claimed = store.claimDelivery({
        deliveryId,
        event: event ?? "unknown",
        receivedAt: now(),
      });
      if (!claimed) {
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "duplicate",
          reason: "duplicate_delivery",
          status: 202,
        });
        return c.json({ ok: true, decision: "duplicate" }, 202);
      }

      if (event === null || event.trim() === "") {
        store.recordDecision({
          deliveryId,
          decision: "rejected",
          reason: "missing_event",
          repository: null,
          sender: null,
        });
        log({
          deliveryId,
          event: null,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "missing_event",
          status: 400,
        });
        return c.json({ ok: false, error: "missing_event" }, 400);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        store.recordDecision({
          deliveryId,
          decision: "rejected",
          reason: "invalid_json",
          repository: null,
          sender: null,
        });
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "invalid_json",
          status: 400,
        });
        return c.json({ ok: false, error: "invalid_json" }, 400);
      }

      if (!isJsonObject(payload)) {
        store.recordDecision({
          deliveryId,
          decision: "rejected",
          reason: "invalid_payload",
          repository: null,
          sender: null,
        });
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: "invalid_payload",
          status: 400,
        });
        return c.json({ ok: false, error: "invalid_payload" }, 400);
      }

      const outcome = evaluateWebhook(config, { deliveryId, event, payload });

      if (outcome.kind === "bad_request") {
        store.recordDecision({
          deliveryId,
          decision: "rejected",
          reason: outcome.error,
          repository: null,
          sender: null,
        });
        log({
          deliveryId,
          event,
          repository: null,
          sender: null,
          decision: "rejected",
          reason: outcome.error,
          status: 400,
        });
        return c.json({ ok: false, error: outcome.error }, 400);
      }

      if (outcome.kind === "ignore") {
        store.recordDecision({
          deliveryId,
          decision: "ignored",
          reason: outcome.reason,
          repository: outcome.repository,
          sender: outcome.sender,
        });
        log({
          deliveryId,
          event,
          repository: outcome.repository,
          sender: outcome.sender,
          decision: "ignored",
          reason: outcome.reason,
          status: 202,
        });
        return c.json({ ok: true, decision: "ignored", reason: outcome.reason }, 202);
      }

      const { job } = outcome;
      let lockKey: string | null = null;

      if (config.lockTtlSeconds > 0) {
        lockKey = `${job.repository.toLowerCase()}#${job.target.number}`;
        const locked = store.acquireLock(
          lockKey,
          deliveryId,
          config.lockTtlSeconds * 1000,
          now(),
        );
        if (!locked) {
          store.recordDecision({
            deliveryId,
            decision: "busy",
            reason: "job_in_progress",
            repository: job.repository,
            sender: job.sender,
          });
          log({
            deliveryId,
            event,
            repository: job.repository,
            sender: job.sender,
            decision: "busy",
            reason: "job_in_progress",
            status: 202,
          });
          return c.json({ ok: true, decision: "busy", reason: "job_in_progress" }, 202);
        }
      }

      try {
        await dispatch(job, config);
      } catch (error) {
        if (lockKey !== null) {
          store.releaseLock(lockKey, deliveryId);
        }
        store.deleteDelivery(deliveryId);
        log({
          deliveryId,
          event,
          repository: job.repository,
          sender: job.sender,
          decision: "error",
          reason: "agent_unavailable",
          status: 503,
          detail: error instanceof Error ? error.message : "unknown",
        });
        return c.json({ ok: false, error: "agent_unavailable" }, 503);
      }

      store.recordDecision({
        deliveryId,
        decision: "accepted",
        reason: null,
        repository: job.repository,
        sender: job.sender,
      });
      log({
        deliveryId,
        event,
        repository: job.repository,
        sender: job.sender,
        decision: "accepted",
        reason: null,
        status: 202,
      });
      return c.json({ ok: true, decision: "accepted" }, 202);
    }),
  );

  app.all(
    "/webhooks/github",
    defineHandler((c) =>
      c.json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" }),
    ),
  );

  app.get(
    "/healthz",
    defineHandler((c) => c.json({ ok: true })),
  );

  app.notFound((c) => c.json({ ok: false, error: "not_found" }, 404));

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    if (err instanceof ConfigError) {
      log({
        deliveryId: c.req.header("x-github-delivery") ?? null,
        event: c.req.header("x-github-event") ?? null,
        repository: null,
        sender: null,
        decision: "error",
        reason: "config_error",
        status: 500,
        detail: err.message,
      });
      return c.json({ ok: false, error: "config_error" }, 500);
    }
    log({
      deliveryId: c.req.header("x-github-delivery") ?? null,
      event: c.req.header("x-github-event") ?? null,
      repository: null,
      sender: null,
      decision: "error",
      reason: "internal_error",
      status: 500,
      detail: err instanceof Error ? err.name : "unknown",
    });
    return c.json({ ok: false, error: "internal_error" }, 500);
  });

  return app;
}

export default createApp({ getConfig: () => loadConfig(process.env) });
