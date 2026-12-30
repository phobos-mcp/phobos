import { DurableObject } from "cloudflare:workers";
import type { AckResult, Env, Message, PulledMessage } from "../types.js";

interface MessageRow {
  [key: string]: SqlStorageValue;
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload_json: string;
  correlation_id: string | null;
  created_at: string;
  visible_at: number;
  attempts: number;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_WAIT_SECONDS = 0;
const MAX_WAIT_SECONDS = 30;
const DEFAULT_LEASE_SECONDS = 30;
const MIN_LEASE_SECONDS = 5;
const MAX_LEASE_SECONDS = 300;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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
    correlation_id: row.correlation_id,
    created_at: row.created_at,
    visible_at: row.visible_at,
    attempts: row.attempts,
  };
}

/**
 * Per-(team, agent) durable inbox backed by SQLite.
 *
 * Uses a single `visible_at` timestamp column for both:
 * 1. Avoiding duplicate delivery across consecutive `pull` calls.
 * 2. Lease-based crash recovery when an agent dies before calling `ack`.
 */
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
          correlation_id TEXT,
          created_at TEXT NOT NULL,
          visible_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_messages_visible
          ON messages (visible_at, created_at);
      `);
    });
  }

  /**
   * Persists a new message into this agent's inbox and wakes up any waiting `pull`.
   */
  async enqueue(message: Message): Promise<void> {
    const now = Date.now();
    const payloadJson = JSON.stringify(message.payload ?? null);

    this.sql.exec(
      `INSERT OR IGNORE INTO messages
        (id, team_id, source_agent, event_type, payload_json, correlation_id, created_at, visible_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0);`,
      message.id,
      message.team_id,
      message.source_agent,
      message.event_type,
      payloadJson,
      message.correlation_id,
      message.created_at,
      now,
    );

    this.notifyWaiters();
  }

  /**
   * Pulls up to `limit` available messages, hiding them for `leaseSeconds`.
   * If none are available and `waitSeconds > 0`, blocks until either a new message
   * arrives (instant wake-up) or the timeout elapses.
   */
  async pull(
    limit: number = DEFAULT_LIMIT,
    waitSeconds: number = DEFAULT_WAIT_SECONDS,
    leaseSeconds: number = DEFAULT_LEASE_SECONDS,
  ): Promise<PulledMessage[]> {
    const safeLimit = clamp(Math.floor(limit), 1, MAX_LIMIT);
    const safeWaitMs = clamp(waitSeconds, 0, MAX_WAIT_SECONDS) * 1000;
    const safeLeaseMs =
      clamp(leaseSeconds, MIN_LEASE_SECONDS, MAX_LEASE_SECONDS) * 1000;

    const immediate = this.claimAvailable(safeLimit, safeLeaseMs);
    if (immediate.length > 0 || safeWaitMs <= 0) {
      return immediate;
    }

    await this.waitForMessage(safeWaitMs);
    return this.claimAvailable(safeLimit, safeLeaseMs);
  }

  /**
   * Acknowledges processed messages by deleting them from this mailbox only.
   */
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

  private claimAvailable(limit: number, leaseMs: number): PulledMessage[] {
    const now = Date.now();
    const nextVisibleAt = now + leaseMs;

    const rows = this.sql
      .exec<MessageRow>(
        `SELECT id, team_id, source_agent, event_type, payload_json, correlation_id, created_at, visible_at, attempts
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
