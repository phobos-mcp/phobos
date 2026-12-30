import { DurableObject } from "cloudflare:workers";
import { verifySecret } from "../token.js";
import {
  mailboxName,
  type AgentInfo,
  type CloseEventResult,
  type Env,
  type EventsByAgent,
  type JoinTeamResult,
  type ListSubscribersResult,
  type Message,
  type MessagePayload,
  type PublishResult,
  type Subscription,
  type UnsubscribeResult,
} from "../types.js";

const WILDCARD_EVENT = "*";

interface TeamMetaRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string | null;
  secret_hash: string;
  created_at: string;
}

interface AgentRow {
  [key: string]: SqlStorageValue;
  agent_id: string;
  description: string | null;
  joined_at: string;
}

interface EventRow {
  [key: string]: SqlStorageValue;
  agent_id: string;
  event_type: string;
}

interface SubscriptionRow {
  [key: string]: SqlStorageValue;
  subscriber_agent: string;
  source_agent: string;
  event_type: string;
  created_at: string;
}

interface IdempotencyRow {
  [key: string]: SqlStorageValue;
  source_agent: string;
  idempotency_key: string;
  message_id: string;
  delivered_to: number;
  recipients_json: string;
  created_at: string;
}

export interface PublishOptions {
  to?: string[];
  correlationId?: string;
  idempotencyKey?: string;
}

export class TeamDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS team_meta (
          id TEXT PRIMARY KEY,
          name TEXT,
          secret_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agents (
          agent_id TEXT PRIMARY KEY,
          description TEXT,
          joined_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS events (
          agent_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          PRIMARY KEY (agent_id, event_type)
        );
        CREATE TABLE IF NOT EXISTS subscriptions (
          subscriber_agent TEXT NOT NULL,
          source_agent TEXT NOT NULL,
          event_type TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (subscriber_agent, source_agent, event_type)
        );
        CREATE INDEX IF NOT EXISTS idx_subs_lookup
          ON subscriptions (source_agent, event_type);
        CREATE TABLE IF NOT EXISTS idempotency_keys (
          source_agent TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          message_id TEXT NOT NULL,
          delivered_to INTEGER NOT NULL,
          recipients_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (source_agent, idempotency_key)
        );
      `);
    });
  }

  async init(
    teamId: string,
    creatorAgentId: string,
    secretHash: string,
    name?: string,
    events?: string[],
    description?: string,
  ): Promise<void> {
    const existing = this.getMeta();
    if (existing) {
      throw new Error(`Team "${teamId}" already exists.`);
    }

    const now = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO team_meta (id, name, secret_hash, created_at) VALUES (?, ?, ?, ?);`,
      teamId,
      name ?? null,
      secretHash,
      now,
    );

    this.upsertAgent(creatorAgentId, description, now);
    if (events && events.length > 0) {
      this.setEvents(creatorAgentId, events, true);
    }
  }

  async join(
    agentId: string,
    secret: string,
    events?: string[],
    description?: string,
  ): Promise<JoinTeamResult> {
    const meta = this.getMeta();
    if (!meta) {
      throw new Error("Team not found.");
    }

    const valid = await verifySecret(secret, meta.secret_hash);
    if (!valid) {
      throw new Error("Invalid team join token.");
    }

    const now = new Date().toISOString();
    this.upsertAgent(agentId, description, now);
    if (events && events.length > 0) {
      this.setEvents(agentId, events, false);
    }

    return { team_id: meta.id, agent_id: agentId };
  }

  async registerEvents(
    agentId: string,
    events: string[],
    replace: boolean = false,
  ): Promise<string[]> {
    this.assertMember(agentId);
    this.setEvents(agentId, events, replace);
    return this.getAgentEvents(agentId);
  }

  async listAgents(): Promise<AgentInfo[]> {
    this.assertTeamExists();
    return this.sql
      .exec<AgentRow>(
        `SELECT agent_id, description, joined_at FROM agents ORDER BY joined_at ASC, agent_id ASC;`,
      )
      .toArray()
      .map((row) => ({
        agent_id: row.agent_id,
        description: row.description,
        joined_at: row.joined_at,
      }));
  }

  async listEvents(agentIds?: string[]): Promise<EventsByAgent> {
    this.assertTeamExists();
    const result: EventsByAgent = {};

    let rows: EventRow[];
    if (agentIds && agentIds.length > 0) {
      const uniqueIds = [...new Set(agentIds)];
      for (const id of uniqueIds) {
        result[id] = [];
      }
      const placeholders = uniqueIds.map(() => "?").join(", ");
      rows = this.sql
        .exec<EventRow>(
          `SELECT agent_id, event_type
           FROM events
           WHERE agent_id IN (${placeholders})
           ORDER BY agent_id ASC, event_type ASC;`,
          ...uniqueIds,
        )
        .toArray();
    } else {
      rows = this.sql
        .exec<EventRow>(
          `SELECT agent_id, event_type
           FROM events
           ORDER BY agent_id ASC, event_type ASC;`,
        )
        .toArray();
    }

    for (const row of rows) {
      const list = result[row.agent_id] ?? [];
      list.push(row.event_type);
      result[row.agent_id] = list;
    }

    return result;
  }

  async subscribe(
    subscriberAgent: string,
    sourceAgent: string,
    eventTypes?: string[],
  ): Promise<Subscription[]> {
    this.assertMember(subscriberAgent);
    this.assertAgentExists(sourceAgent);

    const targets =
      !eventTypes || eventTypes.length === 0 || eventTypes.includes(WILDCARD_EVENT)
        ? [WILDCARD_EVENT]
        : [...new Set(eventTypes.map((e) => e.trim()).filter(Boolean))];

    if (targets.length === 0) {
      throw new Error("At least one valid event type is required.");
    }

    const now = new Date().toISOString();
    const saved: Subscription[] = [];

    for (const eventType of targets) {
      this.sql.exec(
        `INSERT OR REPLACE INTO subscriptions
          (subscriber_agent, source_agent, event_type, created_at)
         VALUES (?, ?, ?, ?);`,
        subscriberAgent,
        sourceAgent,
        eventType,
        now,
      );
      saved.push({
        subscriber_agent: subscriberAgent,
        source_agent: sourceAgent,
        event_type: eventType,
        created_at: now,
      });
    }

    return saved;
  }

  async unsubscribe(
    subscriberAgent: string,
    sourceAgent: string,
    eventTypes?: string[],
  ): Promise<UnsubscribeResult> {
    this.assertMember(subscriberAgent);

    const removeAll =
      !eventTypes || eventTypes.length === 0 || eventTypes.includes(WILDCARD_EVENT);

    if (removeAll) {
      const cursor = this.sql.exec(
        `DELETE FROM subscriptions WHERE subscriber_agent = ? AND source_agent = ?;`,
        subscriberAgent,
        sourceAgent,
      );
      return { removed: cursor.rowsWritten };
    }

    const targets = [...new Set(eventTypes.map((e) => e.trim()).filter(Boolean))];
    let removed = 0;
    for (const eventType of targets) {
      const cursor = this.sql.exec(
        `DELETE FROM subscriptions
         WHERE subscriber_agent = ? AND source_agent = ? AND event_type = ?;`,
        subscriberAgent,
        sourceAgent,
        eventType,
      );
      removed += cursor.rowsWritten;
    }

    return { removed };
  }

  async listSubscribers(
    ownerAgent: string,
    eventType?: string,
  ): Promise<ListSubscribersResult> {
    this.assertMember(ownerAgent);

    if (eventType !== undefined) {
      const cleanEvent = eventType.trim();
      this.assertDeclaredEvent(ownerAgent, cleanEvent);
      const rows = this.sql
        .exec<Pick<SubscriptionRow, "subscriber_agent">>(
          `SELECT DISTINCT subscriber_agent
           FROM subscriptions
           WHERE source_agent = ? AND event_type IN (?, ?)
           ORDER BY subscriber_agent ASC;`,
          ownerAgent,
          cleanEvent,
          WILDCARD_EVENT,
        )
        .toArray();
      return {
        event_type: cleanEvent,
        subscribers: rows
          .map((r) => r.subscriber_agent)
          .filter((id) => id !== ownerAgent),
      };
    }

    const ownerEvents = this.getAgentEvents(ownerAgent);
    const allRows = this.sql
      .exec<Pick<SubscriptionRow, "subscriber_agent" | "event_type">>(
        `SELECT subscriber_agent, event_type
         FROM subscriptions
         WHERE source_agent = ?
         ORDER BY subscriber_agent ASC;`,
        ownerAgent,
      )
      .toArray()
      .filter((r) => r.subscriber_agent !== ownerAgent);

    const wildcardSet = new Set<string>();
    const byEventSets = new Map<string, Set<string>>();
    for (const evt of ownerEvents) {
      byEventSets.set(evt, new Set<string>());
    }

    for (const row of allRows) {
      if (row.event_type === WILDCARD_EVENT) {
        wildcardSet.add(row.subscriber_agent);
      } else {
        const set = byEventSets.get(row.event_type);
        if (set) set.add(row.subscriber_agent);
      }
    }

    const wildcardSubscribers = [...wildcardSet].sort();
    const subscribersByEvent: Record<string, string[]> = {};
    for (const evt of ownerEvents) {
      const merged = new Set([...(byEventSets.get(evt) ?? []), ...wildcardSet]);
      subscribersByEvent[evt] = [...merged].sort();
    }

    return {
      wildcard_subscribers: wildcardSubscribers,
      subscribers_by_event: subscribersByEvent,
    };
  }

  async closeEvent(ownerAgent: string, eventType: string): Promise<CloseEventResult> {
    this.assertMember(ownerAgent);
    const cleanEvent = eventType.trim();
    if (!cleanEvent || cleanEvent === WILDCARD_EVENT) {
      throw new Error("event_type must be a non-empty event name.");
    }

    const deletedEvent = this.sql.exec(
      `DELETE FROM events WHERE agent_id = ? AND event_type = ?;`,
      ownerAgent,
      cleanEvent,
    );

    if (deletedEvent.rowsWritten === 0) {
      return {
        event_type: cleanEvent,
        closed: false,
        removed_subscriptions: 0,
      };
    }

    const deletedSubs = this.sql.exec(
      `DELETE FROM subscriptions WHERE source_agent = ? AND event_type = ?;`,
      ownerAgent,
      cleanEvent,
    );

    return {
      event_type: cleanEvent,
      closed: true,
      removed_subscriptions: deletedSubs.rowsWritten,
    };
  }

  async publish(
    sourceAgent: string,
    eventType: string,
    payload: MessagePayload,
    opts?: PublishOptions,
  ): Promise<PublishResult> {
    const meta = this.assertTeamExists();
    this.assertMember(sourceAgent);

    const cleanEvent = eventType.trim();
    if (!cleanEvent) {
      throw new Error("event_type must be a non-empty string.");
    }

    const idempotencyKey = opts?.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      const existing = this.sql
        .exec<IdempotencyRow>(
          `SELECT source_agent, idempotency_key, message_id, delivered_to, recipients_json, created_at
           FROM idempotency_keys
           WHERE source_agent = ? AND idempotency_key = ?
           LIMIT 1;`,
          sourceAgent,
          idempotencyKey,
        )
        .toArray()[0];
      if (existing) {
        let recipients: string[] = [];
        try {
          recipients = JSON.parse(existing.recipients_json);
        } catch {
          recipients = [];
        }
        return {
          message_id: existing.message_id,
          delivered_to: existing.delivered_to,
          recipients,
          duplicate: true,
        };
      }
    }

    const isPrivate = opts?.to !== undefined && opts.to.length > 0;
    let recipients: string[];

    if (isPrivate) {
      const requested = [...new Set(opts.to!.map((id) => id.trim()).filter(Boolean))];
      for (const recipientId of requested) {
        this.assertAgentExists(recipientId);
      }
      recipients = requested;
    } else {
      this.assertDeclaredEvent(sourceAgent, cleanEvent);
      const rows = this.sql
        .exec<Pick<SubscriptionRow, "subscriber_agent">>(
          `SELECT DISTINCT subscriber_agent
           FROM subscriptions
           WHERE source_agent = ? AND event_type IN (?, ?);`,
          sourceAgent,
          cleanEvent,
          WILDCARD_EVENT,
        )
        .toArray();
      recipients = rows
        .map((r) => r.subscriber_agent)
        .filter((id) => id !== sourceAgent);
    }

    const message: Message = {
      id: crypto.randomUUID(),
      team_id: meta.id,
      source_agent: sourceAgent,
      event_type: cleanEvent,
      payload: payload ?? null,
      delivery: isPrivate ? "private" : "broadcast",
      correlation_id: opts?.correlationId?.trim() || null,
      to: isPrivate ? recipients : null,
      created_at: new Date().toISOString(),
    };

    await Promise.all(
      recipients.map(async (recipientId) => {
        const stub = this.env.MAILBOX_DO.get(
          this.env.MAILBOX_DO.idFromName(mailboxName(meta.id, recipientId)),
        );
        await stub.enqueue(message);
      }),
    );

    if (idempotencyKey) {
      this.sql.exec(
        `INSERT OR IGNORE INTO idempotency_keys
          (source_agent, idempotency_key, message_id, delivered_to, recipients_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?);`,
        sourceAgent,
        idempotencyKey,
        message.id,
        recipients.length,
        JSON.stringify(recipients),
        message.created_at,
      );
    }

    return {
      message_id: message.id,
      delivered_to: recipients.length,
      recipients,
      duplicate: false,
    };
  }

  private getMeta(): TeamMetaRow | null {
    const rows = this.sql
      .exec<TeamMetaRow>(
        `SELECT id, name, secret_hash, created_at FROM team_meta LIMIT 1;`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private assertTeamExists(): TeamMetaRow {
    const meta = this.getMeta();
    if (!meta) {
      throw new Error("Team not found.");
    }
    return meta;
  }

  private assertMember(agentId: string): void {
    this.assertTeamExists();
    const rows = this.sql
      .exec<{ agent_id: string }>(
        `SELECT agent_id FROM agents WHERE agent_id = ? LIMIT 1;`,
        agentId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new Error(
        `Agent "${agentId}" is not a member of this team. Join the team first.`,
      );
    }
  }

  private assertAgentExists(agentId: string): void {
    const rows = this.sql
      .exec<{ agent_id: string }>(
        `SELECT agent_id FROM agents WHERE agent_id = ? LIMIT 1;`,
        agentId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new Error(`Unknown agent "${agentId}" in this team.`);
    }
  }

  private assertDeclaredEvent(agentId: string, eventType: string): void {
    const rows = this.sql
      .exec<{ event_type: string }>(
        `SELECT event_type FROM events WHERE agent_id = ? AND event_type = ? LIMIT 1;`,
        agentId,
        eventType,
      )
      .toArray();
    if (rows.length === 0) {
      throw new Error(
        `Event "${eventType}" is not declared by agent "${agentId}". Register it first with register_events.`,
      );
    }
  }

  private upsertAgent(
    agentId: string,
    description: string | undefined,
    joinedAt: string,
  ): void {
    this.sql.exec(
      `INSERT INTO agents (agent_id, description, joined_at)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         description = excluded.description,
         joined_at = excluded.joined_at;`,
      agentId,
      description ?? null,
      joinedAt,
    );
  }

  private setEvents(agentId: string, events: string[], replace: boolean): void {
    if (replace) {
      this.sql.exec(`DELETE FROM events WHERE agent_id = ?;`, agentId);
    }
    for (const raw of events) {
      const eventType = raw.trim();
      if (!eventType || eventType === WILDCARD_EVENT) continue;
      this.sql.exec(
        `INSERT OR IGNORE INTO events (agent_id, event_type) VALUES (?, ?);`,
        agentId,
        eventType,
      );
    }
  }

  private getAgentEvents(agentId: string): string[] {
    return this.sql
      .exec<{ event_type: string }>(
        `SELECT event_type FROM events WHERE agent_id = ? ORDER BY event_type ASC;`,
        agentId,
      )
      .toArray()
      .map((r) => r.event_type);
  }
}
