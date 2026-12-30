import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logEvent } from "./log.js";
import { createJoinToken, generateTeamId, parseJoinToken } from "./token.js";
import { mailboxName, type Env } from "./types.js";

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(tool: string, agentId: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  logEvent("tool_error", { tool, agent_id: agentId, error: message });
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function getTeamStub(env: Env, teamId: string) {
  return env.TEAM_DO.get(env.TEAM_DO.idFromName(teamId));
}

function getMailboxStub(env: Env, teamId: string, agentId: string) {
  return env.MAILBOX_DO.get(
    env.MAILBOX_DO.idFromName(mailboxName(teamId, agentId)),
  );
}

export function createPhobosMcpServer(env: Env, agentId: string): McpServer {
  const server = new McpServer({
    name: "phobos",
    version: "0.1.0",
  });

  server.tool(
    "create_team",
    "Create a new agent team and receive a shareable join token. You are automatically added to the team.",
    {
      name: z.string().min(1).max(100).optional().describe("Optional human-readable team name"),
      description: z.string().max(300).optional().describe("Optional description of your role"),
      events: z.array(z.string().min(1)).optional().describe("Optional initial event names you emit"),
    },
    async ({ name, description, events }) => {
      try {
        const teamId = generateTeamId();
        const { token, secretHash } = await createJoinToken(teamId);
        const team = getTeamStub(env, teamId);
        await team.init(teamId, agentId, secretHash, name, events, description);
        logEvent("team_created", { team_id: teamId, agent_id: agentId });
        return ok({ team_id: teamId, token });
      } catch (err) {
        return fail("create_team", agentId, err);
      }
    },
  );

  server.tool(
    "join_team",
    "Join an existing team using its invite token.",
    {
      token: z.string().min(1).describe("Join token returned by create_team (phb_<teamId>_<secret>)"),
      description: z.string().max(300).optional().describe("Optional description of your role"),
      events: z.array(z.string().min(1)).optional().describe("Optional initial event names you emit"),
    },
    async ({ token, description, events }) => {
      try {
        const parsed = parseJoinToken(token);
        if (!parsed) {
          throw new Error("Malformed join token. Expected format: phb_<teamId>_<secret>");
        }
        const team = getTeamStub(env, parsed.teamId);
        const result = await team.join(agentId, parsed.secret, events, description);
        logEvent("team_joined", { team_id: result.team_id, agent_id: agentId });
        return ok(result);
      } catch (err) {
        return fail("join_team", agentId, err);
      }
    },
  );

  server.tool(
    "register_events",
    "Declare or update the event types you emit in a team.",
    {
      team_id: z.string().min(1),
      events: z.array(z.string().min(1)).min(1),
      replace: z.boolean().optional().describe("If true, replaces your entire event list; otherwise adds to it"),
    },
    async ({ team_id, events, replace }) => {
      try {
        const team = getTeamStub(env, team_id);
        const updated = await team.registerEvents(agentId, events, replace ?? false);
        return ok({ team_id, agent_id: agentId, events: updated });
      } catch (err) {
        return fail("register_events", agentId, err);
      }
    },
  );

  server.tool(
    "list_agents",
    "List all agents currently in a team.",
    {
      team_id: z.string().min(1),
    },
    async ({ team_id }) => {
      try {
        const team = getTeamStub(env, team_id);
        const agents = await team.listAgents();
        return ok({ team_id, agents });
      } catch (err) {
        return fail("list_agents", agentId, err);
      }
    },
  );

  server.tool(
    "list_events",
    "List declared events grouped by agent. Omit `agents` to list all events in the team.",
    {
      team_id: z.string().min(1),
      agents: z.array(z.string().min(1)).optional().describe("Optional agent IDs to filter by"),
    },
    async ({ team_id, agents }) => {
      try {
        const team = getTeamStub(env, team_id);
        const eventsByAgent = await team.listEvents(agents);
        return ok({ team_id, events_by_agent: eventsByAgent });
      } catch (err) {
        return fail("list_events", agentId, err);
      }
    },
  );

  server.tool(
    "subscribe",
    "Subscribe to specific event(s) from an agent, or omit `event_types` to dynamically subscribe to all current and future events from that agent.",
    {
      team_id: z.string().min(1),
      source_agent: z.string().min(1),
      event_types: z.array(z.string().min(1)).optional().describe("Specific events, or omit / pass ['*'] for dynamic subscription"),
    },
    async ({ team_id, source_agent, event_types }) => {
      try {
        const team = getTeamStub(env, team_id);
        const subscriptions = await team.subscribe(agentId, source_agent, event_types);
        return ok({ subscribed: subscriptions });
      } catch (err) {
        return fail("subscribe", agentId, err);
      }
    },
  );

  server.tool(
    "unsubscribe",
    "Unsubscribe from specific event(s) from an agent, or omit `event_types` to remove all subscriptions to that agent. Idempotent.",
    {
      team_id: z.string().min(1),
      source_agent: z.string().min(1),
      event_types: z.array(z.string().min(1)).optional().describe("Specific events, or omit / pass ['*'] to remove all subscriptions to source_agent"),
    },
    async ({ team_id, source_agent, event_types }) => {
      try {
        const team = getTeamStub(env, team_id);
        const result = await team.unsubscribe(agentId, source_agent, event_types);
        logEvent("unsubscribed", {
          team_id,
          agent_id: agentId,
          removed: result.removed,
        });
        return ok(result);
      } catch (err) {
        return fail("unsubscribe", agentId, err);
      }
    },
  );

  server.tool(
    "list_subscribers",
    "List subscribers currently listening to your own event(s). Scoped strictly to your own events.",
    {
      team_id: z.string().min(1),
      event_type: z.string().min(1).optional().describe("Optional specific event you own"),
    },
    async ({ team_id, event_type }) => {
      try {
        const team = getTeamStub(env, team_id);
        const result = await team.listSubscribers(agentId, event_type);
        return ok({ team_id, ...result });
      } catch (err) {
        return fail("list_subscribers", agentId, err);
      }
    },
  );

  server.tool(
    "close_event",
    "Remove one of your own declared events and clean up exact subscriptions to it. Wildcard subscriptions remain intact. Idempotent.",
    {
      team_id: z.string().min(1),
      event_type: z.string().min(1),
    },
    async ({ team_id, event_type }) => {
      try {
        const team = getTeamStub(env, team_id);
        const result = await team.closeEvent(agentId, event_type);
        if (result.closed) {
          logEvent("event_closed", {
            team_id,
            agent_id: agentId,
            event_type: result.event_type,
            removed_subscriptions: result.removed_subscriptions,
          });
        }
        return ok(result);
      } catch (err) {
        return fail("close_event", agentId, err);
      }
    },
  );

  server.tool(
    "publish",
    "Publish a free-form message to subscribers of an event, or privately to specific agent IDs via `to`.",
    {
      team_id: z.string().min(1),
      event_type: z.string().min(1),
      payload: z.unknown().describe("Any free-form JSON value (object, string, array, etc.)"),
      to: z.array(z.string().min(1)).optional().describe("Optional recipient agent IDs for private delivery"),
      correlation_id: z.string().min(1).optional().describe("Optional message ID or thread tag (e.g. for replies)"),
      idempotency_key: z.string().min(1).max(200).optional().describe("Optional caller-generated key to deduplicate retried publish calls"),
    },
    async ({ team_id, event_type, payload, to, correlation_id, idempotency_key }) => {
      try {
        const team = getTeamStub(env, team_id);
        const result = await team.publish(agentId, event_type, payload, {
          to,
          correlationId: correlation_id,
          idempotencyKey: idempotency_key,
        });
        logEvent("publish", {
          team_id,
          agent_id: agentId,
          event_type,
          delivered_to: result.delivered_to,
          private: Boolean(to && to.length > 0),
          duplicate: Boolean(result.duplicate),
        });
        return ok(result);
      } catch (err) {
        return fail("publish", agentId, err);
      }
    },
  );

  server.tool(
    "pull",
    "Long-poll your team mailbox for available messages. Returns immediately when messages exist; otherwise waits up to `wait_seconds`.",
    {
      team_id: z.string().min(1),
      limit: z.number().int().min(1).max(50).optional().describe("Max messages to return (default 10)"),
      wait_seconds: z.number().min(0).max(30).optional().describe("Long-poll wait time in seconds (default 0)"),
      lease_seconds: z.number().int().min(1).max(300).optional().describe("Visibility timeout in seconds before un-acked messages reappear (default 30)"),
      max_attempts: z.number().int().min(1).max(50).optional().describe("Max delivery attempts before moving an un-acked message to dead_letters (default 5)"),
    },
    async ({ team_id, limit, wait_seconds, lease_seconds, max_attempts }) => {
      try {
        const mailbox = getMailboxStub(env, team_id, agentId);
        const messages = await mailbox.pull(
          limit ?? 10,
          wait_seconds ?? 0,
          lease_seconds ?? 30,
          max_attempts ?? 5,
        );
        return ok({ team_id, messages });
      } catch (err) {
        return fail("pull", agentId, err);
      }
    },
  );

  server.tool(
    "ack",
    "Acknowledge processed messages so they are permanently removed from your mailbox.",
    {
      team_id: z.string().min(1),
      message_ids: z.array(z.string().min(1)).min(1),
    },
    async ({ team_id, message_ids }) => {
      try {
        const mailbox = getMailboxStub(env, team_id, agentId);
        const result = await mailbox.ack(message_ids);
        return ok(result);
      } catch (err) {
        return fail("ack", agentId, err);
      }
    },
  );

  server.tool(
    "list_dead_letters",
    "Inspect messages in your mailbox that exceeded max retry attempts and were moved to the dead-letter queue.",
    {
      team_id: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional().describe("Max dead-letter entries to return (default 50)"),
    },
    async ({ team_id, limit }) => {
      try {
        const mailbox = getMailboxStub(env, team_id, agentId);
        const deadLetters = await mailbox.listDeadLetters(limit ?? 50);
        return ok({ team_id, dead_letters: deadLetters });
      } catch (err) {
        return fail("list_dead_letters", agentId, err);
      }
    },
  );

  return server;
}
