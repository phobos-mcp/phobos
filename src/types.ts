import type { MailboxDO } from "./do/mailbox.js";
import type { TeamDO } from "./do/team.js";

export interface Env {
  TEAM_DO: DurableObjectNamespace<TeamDO>;
  MAILBOX_DO: DurableObjectNamespace<MailboxDO>;
}

/**
 * Free-form JSON-compatible payload carried inside a Phobos message.
 */
export type MessagePayload = unknown;

/**
 * Canonical message envelope delivered between agents via Phobos.
 */
export interface Message {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  correlation_id: string | null;
  to: string[] | null;
  created_at: string;
}

/**
 * Message returned from a MailboxDO pull, including lease metadata.
 */
export interface PulledMessage {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  correlation_id: string | null;
  created_at: string;
  visible_at: number;
  attempts: number;
}

export interface AgentInfo {
  agent_id: string;
  description: string | null;
  joined_at: string;
}

export type EventsByAgent = Record<string, string[]>;

export interface Subscription {
  subscriber_agent: string;
  source_agent: string;
  event_type: string; // "*" means dynamic subscription to all events from source_agent
  created_at: string;
}

export interface CreateTeamResult {
  team_id: string;
  token: string;
}

export interface JoinTeamResult {
  team_id: string;
  agent_id: string;
}

export interface PublishResult {
  message_id: string;
  delivered_to: number;
  recipients: string[];
  duplicate?: boolean;
}

/**
 * Message moved out of an agent's active inbox after exhausting max retry attempts.
 */
export interface DeadLetterMessage {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  correlation_id: string | null;
  created_at: string;
  dead_lettered_at: string;
  attempts: number;
}

export interface AckResult {
  acked: number;
}

/**
 * Mailbox key is scoped per (team, agent) so one agent can belong to multiple teams
 * with completely isolated inboxes.
 */
export function mailboxName(teamId: string, agentId: string): string {
  return `${teamId}::${agentId}`;
}
