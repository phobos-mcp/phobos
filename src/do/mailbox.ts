import { DurableObject } from "cloudflare:workers";
import { logEvent } from "../log.js";
import type {
  AckResult,
  DeadLetterMessage,
  DeliveryMode,
  Env,
  Message,
  PulledMessage,
} from "../types.js";

interface MessageRow {
  [key: string]: SqlStorageValue;
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload_json: string;
  delivery: string;
  correlation_id: string | null;
  created_at: string;
  visible_at: number;
  attempts: number;
}

interface DeadLetterRow {
  [key: string]: SqlStorageValue;
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload_json: string;
  delivery: string;
  correlation_id: string | null;
  created_at: string;
  dead_lettered_at: string;
  attempts: number;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_WAIT_SECONDS = 0;
const MAX_WAIT_SECONDS = 30;
const DEFAULT_LEASE_SECONDS = 30;
const MIN_LEASE_SECONDS = 1;
const MAX_LEASE_SECONDS = 300;
const DEFAULT_MAX_ATTEMPTS = 5;
const MIN_MAX_ATTEMPTS = 1;
const MAX_MAX_ATTEMPTS = 50;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function toDeliveryMode(value: string): DeliveryMode {
  return value === "private" ? "private" : "broadcast";
}

function rowToPulledMessage(row: MessageRow): PulledMessage {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = row.payload_json;
  }
  return {
    id: row.id,
    team_id: row.team_id,
    source_agent: row.source_agent,
    event_type: row.event_type,
    payload,
    delivery: toDeliveryMode(row.delivery),
    correlation_id: row.correlation_id,
    created_at: row.created_at,
    visible_at: row.visible_at,
    attempts: row.attempts,
  };
}

function rowToDeadLetter(row: DeadLetterRow): DeadLetterMessage {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = row.payload_json;
  }
  return {
    id: row.id,
    team_id: row.team_id,
    source_agent: row.source_agent,
    event_type: row.event_type,
    payload,
    delivery: toDeliveryMode(row.delivery),
    correlation_id: row.correlation_id,
    created_at: row.created_at,
    dead_lettered_at: row.dead_lettered_at,
    attempts: row.attempts,
  };
}

export class MailboxDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          source_agent TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          delivery TEXT NOT NULL DEFAULT 'broadcast',
          correlation_id TEXT,
          created_at TEXT NOT NULL,
          visible_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_messages_visible
          ON messages (visible_at, created_at);
        CREATE TABLE IF NOT EXISTS dead_letters (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          source_agent TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          delivery TEXT NOT NULL DEFAULT 'broadcast',
          correlation_id TEXT,
          created_at TEXT NOT NULL,
          dead_lettered_at TEXT NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_dead_letters_time
          ON dead_letters (dead_lettered_at DESC);
      `);
      try {
        this.sql.exec(
          `ALTER TABLE messages ADD COLUMN delivery TEXT NOT NULL DEFAULT 'broadcast';`,
        );
      } catch {}
      try {
        this.sql.exec(
          `ALTER TABLE dead_letters ADD COLUMN delivery TEXT NOT NULL DEFAULT 'broadcast';`,
        );
      } catch {}
    });
  }

  async enqueue(message: Message): Promise<void> {
    const now = Date.now();
    const payloadJson = JSON.stringify(message.payload ?? null);

    this.sql.exec(
      `INSERT OR IGNORE INTO messages
        (id, team_id, source_agent, event_type, payload_json, delivery, correlation_id, created_at, visible_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0);`,
      message.id,
      message.team_id,
      message.source_agent,
      message.event_type,
      payloadJson,
      message.delivery,
      message.correlation_id,
      message.created_at,
      now,
    );

    this.notifyWaiters();
  }

  async pull(
    limit: number = DEFAULT_LIMIT,
    waitSeconds: number = DEFAULT_WAIT_SECONDS,
    leaseSeconds: number = DEFAULT_LEASE_SECONDS,
    maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
  ): Promise<PulledMessage[]> {
    const safeLimit = clamp(Math.floor(limit), 1, MAX_LIMIT);
    const safeWaitMs = clamp(waitSeconds, 0, MAX_WAIT_SECONDS) * 1000;
    const safeLeaseMs =
      clamp(leaseSeconds, MIN_LEASE_SECONDS, MAX_LEASE_SECONDS) * 1000;
    const safeMaxAttempts = clamp(
      Math.floor(maxAttempts),
      MIN_MAX_ATTEMPTS,
      MAX_MAX_ATTEMPTS,
    );

    const immediate = this.claimAvailable(safeLimit, safeLeaseMs, safeMaxAttempts);
    if (immediate.length > 0 || safeWaitMs <= 0) {
      return immediate;
    }

    await this.waitForMessage(safeWaitMs);
    return this.claimAvailable(safeLimit, safeLeaseMs, safeMaxAttempts);
  }

  async listDeadLetters(limit: number = 50): Promise<DeadLetterMessage[]> {
    const safeLimit = clamp(Math.floor(limit), 1, 100);
    return this.sql
      .exec<DeadLetterRow>(
        `SELECT id, team_id, source_agent, event_type, payload_json, delivery, correlation_id, created_at, dead_lettered_at, attempts
         FROM dead_letters
         ORDER BY dead_lettered_at DESC, id ASC
         LIMIT ?;`,
        safeLimit,
      )
      .toArray()
      .map(rowToDeadLetter);
  }

  async ack(messageIds: string[]): Promise<AckResult> {
    if (messageIds.length === 0) {
      return { acked: 0 };
    }

    let acked = 0;
    for (const id of messageIds) {
      const cursor = this.sql.exec(`DELETE FROM messages WHERE id = ?;`, id);
      acked += cursor.rowsWritten;
    }
    return { acked };
  }

  private moveExhaustedToDeadLetters(now: number, maxAttempts: number): void {
    const exhausted = this.sql
      .exec<MessageRow>(
        `SELECT id, team_id, source_agent, event_type, payload_json, delivery, correlation_id, created_at, visible_at, attempts
         FROM messages
         WHERE visible_at <= ? AND attempts >= ?;`,
        now,
        maxAttempts,
      )
      .toArray();

    if (exhausted.length === 0) return;

    const deadLetteredAt = new Date(now).toISOString();
    for (const row of exhausted) {
      this.sql.exec(
        `INSERT OR REPLACE INTO dead_letters
          (id, team_id, source_agent, event_type, payload_json, delivery, correlation_id, created_at, dead_lettered_at, attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        row.id,
        row.team_id,
        row.source_agent,
        row.event_type,
        row.payload_json,
        row.delivery,
        row.correlation_id,
        row.created_at,
        deadLetteredAt,
        row.attempts,
      );
      this.sql.exec(`DELETE FROM messages WHERE id = ?;`, row.id);
    }

    logEvent("dlq_moved", {
      team_id: exhausted[0]?.team_id,
      count: exhausted.length,
    });
  }

  private claimAvailable(
    limit: number,
    leaseMs: number,
    maxAttempts: number,
  ): PulledMessage[] {
    const now = Date.now();
    this.moveExhaustedToDeadLetters(now, maxAttempts);

    const nextVisibleAt = now + leaseMs;

    const rows = this.sql
      .exec<MessageRow>(
        `SELECT id, team_id, source_agent, event_type, payload_json, delivery, correlation_id, created_at, visible_at, attempts
         FROM messages
         WHERE visible_at <= ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?;`,
        now,
        limit,
      )
      .toArray();

    if (rows.length === 0) {
      return [];
    }

    for (const row of rows) {
      this.sql.exec(
        `UPDATE messages
         SET visible_at = ?, attempts = attempts + 1
         WHERE id = ?;`,
        nextVisibleAt,
        row.id,
      );
      row.visible_at = nextVisibleAt;
      row.attempts += 1;
    }

    return rows.map(rowToPulledMessage);
  }

  private waitForMessage(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };

      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  private notifyWaiters(): void {
    for (const wake of [...this.waiters]) {
      wake();
    }
  }
}
