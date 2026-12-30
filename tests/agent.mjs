import assert from "node:assert/strict";

const DEFAULT_BASE_URL = process.env.PHOBOS_URL ?? "http://127.0.0.1:8787";

let nextRpcId = 1;

export class TestAgent {
  constructor(agentId, baseUrl = DEFAULT_BASE_URL) {
    this.agentId = agentId;
    this.baseUrl = baseUrl;
  }

  async call(name, args) {
    const res = await fetch(`${this.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Agent-Id": this.agentId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
    });

    assert.equal(res.status, 200, `Expected HTTP 200 for ${name}, got ${res.status}`);
    const body = await res.json();
    if (body.error) {
      throw new Error(`RPC error in ${name}: ${JSON.stringify(body.error)}`);
    }

    const result = body.result;
    const text = result?.content?.[0]?.text ?? "";
    if (result?.isError) {
      return { isError: true, text, data: null };
    }
    return { isError: false, text, data: JSON.parse(text) };
  }

  async expectOk(name, args) {
    const res = await this.call(name, args);
    assert.equal(
      res.isError,
      false,
      `Expected ${name} as ${this.agentId} to succeed, got error: ${res.text}`,
    );
    return res.data;
  }

  async expectError(name, args) {
    const res = await this.call(name, args);
    assert.equal(
      res.isError,
      true,
      `Expected ${name} as ${this.agentId} to fail, but it succeeded: ${res.text}`,
    );
    return res.text;
  }

  createTeam(args = {}) {
    return this.expectOk("create_team", args);
  }

  joinTeam(token, opts = {}) {
    return this.expectOk("join_team", { token, ...opts });
  }

  registerEvents(teamId, events, replace = false) {
    return this.expectOk("register_events", {
      team_id: teamId,
      events,
      replace,
    });
  }

  listAgents(teamId) {
    return this.expectOk("list_agents", { team_id: teamId });
  }

  listEvents(teamId, agents) {
    const args = { team_id: teamId };
    if (agents) args.agents = agents;
    return this.expectOk("list_events", args);
  }

  subscribe(teamId, sourceAgent, eventTypes) {
    const args = { team_id: teamId, source_agent: sourceAgent };
    if (eventTypes) args.event_types = eventTypes;
    return this.expectOk("subscribe", args);
  }

  unsubscribe(teamId, sourceAgent, eventTypes) {
    const args = { team_id: teamId, source_agent: sourceAgent };
    if (eventTypes) args.event_types = eventTypes;
    return this.expectOk("unsubscribe", args);
  }

  listSubscribers(teamId, eventType) {
    const args = { team_id: teamId };
    if (eventType) args.event_type = eventType;
    return this.expectOk("list_subscribers", args);
  }

  closeEvent(teamId, eventType) {
    return this.expectOk("close_event", {
      team_id: teamId,
      event_type: eventType,
    });
  }

  publish(teamId, eventType, payload, opts = {}) {
    const args = {
      team_id: teamId,
      event_type: eventType,
      payload,
    };
    if (opts.to) args.to = opts.to;
    if (opts.correlationId) args.correlation_id = opts.correlationId;
    if (opts.idempotencyKey) args.idempotency_key = opts.idempotencyKey;
    return this.expectOk("publish", args);
  }

  pull(teamId, opts = {}) {
    return this.expectOk("pull", { team_id: teamId, ...opts });
  }

  ack(teamId, messageIds) {
    return this.expectOk("ack", { team_id: teamId, message_ids: messageIds });
  }

  listDeadLetters(teamId, limit = 50) {
    return this.expectOk("list_dead_letters", { team_id: teamId, limit });
  }
}
