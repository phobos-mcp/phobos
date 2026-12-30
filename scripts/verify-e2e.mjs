import assert from "node:assert/strict";

const BASE_URL = process.env.PHOBOS_URL ?? "http://127.0.0.1:8787";

let rpcId = 1;

async function callTool(agentId, name, args) {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Agent-Id": agentId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId++,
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
    return { isError: true, text };
  }
  return { isError: false, data: JSON.parse(text) };
}

async function run() {
  console.log("1. Checking /health...");
  const health = await fetch(`${BASE_URL}/health`).then((r) => r.json());
  assert.equal(health.ok, true);

  console.log("2. Creating team as agent-a...");
  const created = await callTool("agent-a", "create_team", {
    name: "alpha",
    events: ["pr_opened"],
  });
  assert.equal(created.isError, false, created.text);
  const { team_id: teamId, token } = created.data;
  assert.ok(teamId);
  assert.ok(token.startsWith(`phb_${teamId}_`));

  console.log("3. Rejecting bad token & joining with valid token...");
  const badJoin = await callTool("agent-b", "join_team", {
    token: `phb_${teamId}_wrongsecret`,
  });
  assert.equal(badJoin.isError, true);

  const joinB = await callTool("agent-b", "join_team", {
    token,
    events: ["review_done"],
  });
  assert.equal(joinB.isError, false, joinB.text);

  const joinC = await callTool("agent-c", "join_team", { token });
  assert.equal(joinC.isError, false, joinC.text);

  console.log("4. Listing agents and events...");
  const agents = await callTool("agent-b", "list_agents", { team_id: teamId });
  assert.deepEqual(
    agents.data.agents.map((a) => a.agent_id).sort(),
    ["agent-a", "agent-b", "agent-c"],
  );

  const allEvents = await callTool("agent-b", "list_events", { team_id: teamId });
  assert.deepEqual(allEvents.data.events_by_agent["agent-a"], ["pr_opened"]);
  assert.deepEqual(allEvents.data.events_by_agent["agent-b"], ["review_done"]);

  const filteredEvents = await callTool("agent-b", "list_events", {
    team_id: teamId,
    agents: ["agent-a"],
  });
  assert.deepEqual(Object.keys(filteredEvents.data.events_by_agent), ["agent-a"]);

  console.log("5. Testing dynamic wildcard subscription...");
  const subB = await callTool("agent-b", "subscribe", {
    team_id: teamId,
    source_agent: "agent-a",
  });
  assert.equal(subB.data.subscribed[0].event_type, "*");

  // agent-a registers a NEW event AFTER agent-b subscribed dynamically
  const regNew = await callTool("agent-a", "register_events", {
    team_id: teamId,
    events: ["tests_failed"],
  });
  assert.ok(regNew.data.events.includes("tests_failed"));

  console.log("6. Testing long-poll wake-up (agent-b waits, agent-a publishes after 800ms)...");
  const startWait = Date.now();
  const pullPromise = callTool("agent-b", "pull", {
    team_id: teamId,
    limit: 10,
    wait_seconds: 8,
  });

  await new Promise((r) => setTimeout(r, 800));
  const pub1 = await callTool("agent-a", "publish", {
    team_id: teamId,
    event_type: "tests_failed",
    payload: { suite: "auth", failed: 2 },
  });
  assert.equal(pub1.data.delivered_to, 1);

  const pulled1 = await pullPromise;
  const elapsed = Date.now() - startWait;
  assert.equal(pulled1.data.messages.length, 1);
  assert.equal(pulled1.data.messages[0].event_type, "tests_failed");
  assert.deepEqual(pulled1.data.messages[0].payload, { suite: "auth", failed: 2 });
  assert.ok(elapsed < 4000, `Expected quick wake-up, took ${elapsed}ms`);
  console.log(`   Wake-up succeeded in ${elapsed}ms!`);

  console.log("7. Testing lease hides message from immediate second pull & ack deletes it...");
  const pulledAgain = await callTool("agent-b", "pull", {
    team_id: teamId,
    limit: 10,
    wait_seconds: 0,
  });
  assert.equal(pulledAgain.data.messages.length, 0);

  const acked = await callTool("agent-b", "ack", {
    team_id: teamId,
    message_ids: [pulled1.data.messages[0].id],
  });
  assert.equal(acked.data.acked, 1);

  console.log("8. Testing private delivery (to) + correlation_id...");
  const priv = await callTool("agent-a", "publish", {
    team_id: teamId,
    event_type: "direct_note",
    payload: { text: "just for C" },
    to: ["agent-c"],
    correlation_id: pub1.data.message_id,
  });
  assert.deepEqual(priv.data.recipients, ["agent-c"]);

  const bPull = await callTool("agent-b", "pull", { team_id: teamId, wait_seconds: 0 });
  assert.equal(bPull.data.messages.length, 0);

  const cPull = await callTool("agent-c", "pull", { team_id: teamId, wait_seconds: 0 });
  assert.equal(cPull.data.messages.length, 1);
  assert.equal(cPull.data.messages[0].correlation_id, pub1.data.message_id);
  assert.deepEqual(cPull.data.messages[0].payload, { text: "just for C" });

  console.log("9. Testing empty long-poll timeout (~2s)...");
  const emptyStart = Date.now();
  const emptyPull = await callTool("agent-c", "pull", {
    team_id: teamId,
    wait_seconds: 2,
  });
  const emptyElapsed = Date.now() - emptyStart;
  assert.equal(emptyPull.data.messages.length, 0);
  assert.ok(emptyElapsed >= 1800, `Expected ~2s wait, got ${emptyElapsed}ms`);
  console.log(`   Empty poll returned cleanly in ${emptyElapsed}ms!`);

  console.log("10. Testing idempotency_key deduplication on publish...");
  const idem1 = await callTool("agent-a", "publish", {
    team_id: teamId,
    event_type: "pr_opened",
    payload: { pr: 99 },
    idempotency_key: "idem-pr-99",
  });
  assert.equal(idem1.data.duplicate, false);
  const idem2 = await callTool("agent-a", "publish", {
    team_id: teamId,
    event_type: "pr_opened",
    payload: { pr: 99 },
    idempotency_key: "idem-pr-99",
  });
  assert.equal(idem2.data.duplicate, true);
  assert.equal(idem2.data.message_id, idem1.data.message_id);

  const bIdemPull = await callTool("agent-b", "pull", { team_id: teamId, wait_seconds: 0 });
  assert.equal(bIdemPull.data.messages.length, 1);
  assert.equal(bIdemPull.data.messages[0].id, idem1.data.message_id);
  await callTool("agent-b", "ack", {
    team_id: teamId,
    message_ids: [idem1.data.message_id],
  });

  console.log("11. Testing max-retry cap and dead-letter queue (DLQ)...");
  const poison = await callTool("agent-a", "publish", {
    team_id: teamId,
    event_type: "poison_pill",
    payload: { bad: true },
    to: ["agent-c"],
  });
  // Ack the earlier private message from check #8 so agent-c only has the poison pill
  await callTool("agent-c", "ack", {
    team_id: teamId,
    message_ids: [cPull.data.messages[0].id],
  });

  // Attempt 1 (without acking)
  const p1 = await callTool("agent-c", "pull", {
    team_id: teamId,
    lease_seconds: 1,
    max_attempts: 2,
    wait_seconds: 0,
  });
  assert.equal(p1.data.messages.length, 1);
  assert.equal(p1.data.messages[0].attempts, 1);

  await new Promise((r) => setTimeout(r, 1200));

  // Attempt 2 (without acking)
  const p2 = await callTool("agent-c", "pull", {
    team_id: teamId,
    lease_seconds: 1,
    max_attempts: 2,
    wait_seconds: 0,
  });
  assert.equal(p2.data.messages.length, 1);
  assert.equal(p2.data.messages[0].attempts, 2);

  await new Promise((r) => setTimeout(r, 1200));

  // Next pull moves the exhausted message to dead_letters and returns []
  const p3 = await callTool("agent-c", "pull", {
    team_id: teamId,
    lease_seconds: 1,
    max_attempts: 2,
    wait_seconds: 0,
  });
  assert.equal(p3.data.messages.length, 0);

  const dlq = await callTool("agent-c", "list_dead_letters", { team_id: teamId });
  assert.equal(dlq.data.dead_letters.length, 1);
  assert.equal(dlq.data.dead_letters[0].id, poison.data.message_id);
  assert.equal(dlq.data.dead_letters[0].attempts, 2);
  assert.ok(dlq.data.dead_letters[0].dead_lettered_at);

  console.log("\nALL E2E CHECKS PASSED.");
}

run().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
