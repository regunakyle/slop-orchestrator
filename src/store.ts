import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

type SqliteModule = typeof import("bun:sqlite");

function loadSqlite(): SqliteModule {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as SqliteModule | undefined;
  if (sqlite === undefined) {
    throw new Error("bun:sqlite is not available in this runtime");
  }
  return sqlite;
}

export type ClaimDeliveryInput = {
  deliveryId: string;
  event: string;
  receivedAt: number;
};

export type RecordDecisionInput = {
  deliveryId: string;
  decision: string;
  reason: string | null;
  repository: string | null;
  sender: string | null;
};

export type Store = {
  claimDelivery(input: ClaimDeliveryInput): boolean;
  recordDecision(input: RecordDecisionInput): void;
  deleteDelivery(deliveryId: string): void;
  acquireLock(key: string, deliveryId: string, ttlMs: number, nowMs: number): boolean;
  releaseLock(key: string, deliveryId: string): void;
  close(): void;
};

export function openStore(path: string): Store {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const { Database } = loadSqlite();
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");

  db.run(`
    CREATE TABLE IF NOT EXISTS deliveries (
      delivery_id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT,
      repository TEXT,
      sender TEXT,
      received_at INTEGER NOT NULL,
      decided_at INTEGER
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS locks (
      key TEXT PRIMARY KEY,
      delivery_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `);

  const insertDelivery = db.query(
    "INSERT OR IGNORE INTO deliveries (delivery_id, event, decision, received_at) VALUES (?1, ?2, 'pending', ?3)",
  );
  const updateDecision = db.query(
    "UPDATE deliveries SET decision = ?2, reason = ?3, repository = ?4, sender = ?5, decided_at = ?6 WHERE delivery_id = ?1",
  );
  const removeDelivery = db.query("DELETE FROM deliveries WHERE delivery_id = ?1");
  const removeExpiredLock = db.query("DELETE FROM locks WHERE key = ?1 AND expires_at <= ?2");
  const insertLock = db.query(
    "INSERT OR IGNORE INTO locks (key, delivery_id, expires_at) VALUES (?1, ?2, ?3)",
  );
  const removeLock = db.query("DELETE FROM locks WHERE key = ?1 AND delivery_id = ?2");

  const acquire = db.transaction(
    (key: string, deliveryId: string, ttlMs: number, nowMs: number): boolean => {
      removeExpiredLock.run(key, nowMs);
      const result = insertLock.run(key, deliveryId, nowMs + ttlMs);
      return result.changes === 1;
    },
  );

  return {
    claimDelivery(input) {
      const result = insertDelivery.run(input.deliveryId, input.event, input.receivedAt);
      return result.changes === 1;
    },
    recordDecision(input) {
      updateDecision.run(
        input.deliveryId,
        input.decision,
        input.reason,
        input.repository,
        input.sender,
        Date.now(),
      );
    },
    deleteDelivery(deliveryId) {
      removeDelivery.run(deliveryId);
    },
    acquireLock(key, deliveryId, ttlMs, nowMs) {
      return acquire(key, deliveryId, ttlMs, nowMs);
    },
    releaseLock(key, deliveryId) {
      removeLock.run(key, deliveryId);
    },
    close() {
      db.close();
    },
  };
}
