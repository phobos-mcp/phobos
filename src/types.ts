import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { MailboxDO } from "./do/mailbox.js";
import type { TeamDO } from "./do/team.js";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface OAuthProps {
  agentId: string;
  githubLogin: string;
}

export interface Env {
  TEAM_DO: DurableObjectNamespace<TeamDO>;
  MAILBOX_DO: DurableObjectNamespace<MailboxDO>;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  MCP_RATE_LIMITER: RateLimiterBinding;
  AUTH_RATE_LIMITER: RateLimiterBinding;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  MCP_RESOURCE?: string;
  ALLOW_DEV_AGENT_HEADER?: string;
}

export type MessagePayload = unknown;

export type DeliveryMode = "private" | "broadcast";

export interface Message {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  delivery: DeliveryMode;
  correlation_id: string | null;
  to: string[] | null;
  created_at: string;
}

export interface PulledMessage {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  delivery: DeliveryMode;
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
  event_type: string;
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

export interface DeadLetterMessage {
  id: string;
  team_id: string;
  source_agent: string;
  event_type: string;
  payload: MessagePayload;
  delivery: DeliveryMode;
  correlation_id: string | null;
  created_at: string;
  dead_lettered_at: string;
  attempts: number;
}

export interface AckResult {
  acked: number;
}

export interface UnsubscribeResult {
  removed: number;
}

export interface CloseEventResult {
  event_type: string;
  closed: boolean;
  removed_subscriptions: number;
}

export type ListSubscribersResult =
  | { event_type: string; subscribers: string[] }
  | { wildcard_subscribers: string[]; subscribers_by_event: Record<string, string[]> };

export function mailboxName(teamId: string, agentId: string): string {
  return `${teamId}::${agentId}`;
}
