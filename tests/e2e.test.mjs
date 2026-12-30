import assert from "node:assert/strict";
import test from "node:test";
import { TestAgent } from "./agent.mjs";

const BASE_URL = process.env.PHOBOS_URL ?? "http://127.0.0.1:8787";

async function setupTeam(creatorId, creatorOpts = {}, joiners = []) {
  const creator = new TestAgent(creatorId, BASE_URL);
  const { team_id: teamId, token } = await creator.createTeam(creatorOpts);
  const members = { [creatorId]: creator };

  for (const joiner of joiners) {
    const id = typeof joiner === "string" ? joiner : joiner.id;
    const opts = typeof joiner === "string" ? {} : joiner.opts ?? {};
    const agent = new TestAgent(id, BASE_URL);
    await agent.joinTeam(token, opts);
    members[id] = agent;
  }

  return { teamId, token, members };
}

test("1. /health returns ok", async () => {
  const res = await fetch(`${BASE_URL}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test("2. team lifecycle & token validation", async () => {
  const a = new TestAgent("t2-a", BASE_URL);
  const b = new TestAgent("t2-b", BASE_URL);
  const c = new TestAgent("t2-c", BASE_URL);

  const { team_id: teamId, token } = await a.createTeam({
    name: "alpha",
    events: ["pr_opened"],
  });
  assert.ok(teamId);
  assert.ok(token.startsWith(`phb_${teamId}_`));

  await b.expectError("join_team", { token: "not-a-valid-token" });
  await b.expectError("join_team", { token: `phb_${teamId}_wrongsecret` });

  const joinedB = await b.joinTeam(token, { events: ["review_done"] });
  assert.equal(joinedB.team_id, teamId);
  const joinedC = await c.joinTeam(token);
  assert.equal(joinedC.team_id, teamId);
});

test("3. discovery & register_events with replace: true", async () => {
  const { teamId, members } = await setupTeam(
    "t3-a",
    { events: ["evt_1", "evt_2"] },
    [{ id: "t3-b", opts: { events: ["b_evt"] } }],
  );

  const agents = await members["t3-b"].listAgents(teamId);
  assert.deepEqual(
    agents.agents.map((a) => a.agent_id).sort(),
    ["t3-a", "t3-b"],
  );

  const allEvents = await members["t3-b"].listEvents(teamId);
  assert.deepEqual(allEvents.events_by_agent["t3-a"], ["evt_1", "evt_2"]);
  assert.deepEqual(allEvents.events_by_agent["t3-b"], ["b_evt"]);

  const filtered = await members["t3-b"].listEvents(teamId, ["t3-a"]);
  assert.deepEqual(Object.keys(filtered.events_by_agent), ["t3-a"]);

  const replaced = await members["t3-a"].registerEvents(teamId, ["evt_3"], true);
  assert.deepEqual(replaced.events, ["evt_3"]);
});

test("4. mutual subscriptions, broadcast excludes sender, and correlation_id reply", async () => {
  const { teamId, members } = await setupTeam(
    "t4-a",
    { events: ["task_created"] },
    [{ id: "t4-b", opts: { events: ["task_reply"] } }],
  );
  const a = members["t4-a"];
  const b = members["t4-b"];

  await a.subscribe(teamId, "t4-b", ["task_reply"]);
  await b.subscribe(teamId, "t4-a", ["task_created"]);

  const sent = await a.publish(teamId, "task_created", { task: "write docs" });
  assert.equal(sent.delivered_to, 1);
  assert.deepEqual(sent.recipients, ["t4-b"]);

  const aSelfPull = await a.pull(teamId, { wait_seconds: 0 });
  assert.equal(aSelfPull.messages.length, 0);

  const bPull = await b.pull(teamId, { wait_seconds: 0 });
  assert.equal(bPull.messages.length, 1);
  const original = bPull.messages[0];
  assert.equal(original.delivery, "broadcast");
  await b.ack(teamId, [original.id]);

  await b.publish(
    teamId,
    "task_reply",
    { status: "done" },
    { correlationId: original.id },
  );

  const aPull = await a.pull(teamId, { wait_seconds: 0 });
  assert.equal(aPull.messages.length, 1);
  assert.equal(aPull.messages[0].delivery, "broadcast");
  assert.equal(aPull.messages[0].correlation_id, original.id);
  assert.deepEqual(aPull.messages[0].payload, { status: "done" });
  await a.ack(teamId, [aPull.messages[0].id]);
});

test("5. dynamic wildcard subscription receives events registered later", async () => {
  const { teamId, members } = await setupTeam("t5-a", {}, ["t5-b"]);
  const a = members["t5-a"];
  const b = members["t5-b"];

  const sub = await b.subscribe(teamId, "t5-a");
  assert.equal(sub.subscribed[0].event_type, "*");

  await a.registerEvents(teamId, ["brand_new_event"]);
  const pub = await a.publish(teamId, "brand_new_event", { ok: true });
  assert.equal(pub.delivered_to, 1);

  const pulled = await b.pull(teamId, { wait_seconds: 0 });
  assert.equal(pulled.messages.length, 1);
  assert.equal(pulled.messages[0].event_type, "brand_new_event");
});

test("6. private delivery (to) bypasses subscriptions and excludes others", async () => {
  const { teamId, members } = await setupTeam(
    "t6-a",
    { events: ["news"] },
    ["t6-b", "t6-c"],
  );
  const a = members["t6-a"];
  const b = members["t6-b"];
  const c = members["t6-c"];

  await b.subscribe(teamId, "t6-a");

  const priv = await a.publish(
    teamId,
    "direct_note",
    { secret: "for C only" },
    { to: ["t6-c"] },
  );
  assert.deepEqual(priv.recipients, ["t6-c"]);

  const bPull = await b.pull(teamId, { wait_seconds: 0 });
  assert.equal(bPull.messages.length, 0);

  const cPull = await c.pull(teamId, { wait_seconds: 0 });
  assert.equal(cPull.messages.length, 1);
  assert.equal(cPull.messages[0].delivery, "private");
  assert.equal("to" in cPull.messages[0], false);
  assert.deepEqual(cPull.messages[0].payload, { secret: "for C only" });
});

test("7. validation errors for unknown recipient, undeclared event, and non-member", async () => {
  const { teamId, members } = await setupTeam(
    "t7-a",
    { events: ["declared"] },
    ["t7-b"],
  );
  const a = members["t7-a"];
  const outsider = new TestAgent("t7-outsider", BASE_URL);

  await a.expectError("publish", {
    team_id: teamId,
    event_type: "undeclared_event",
    payload: {},
  });

  await a.expectError("publish", {
    team_id: teamId,
    event_type: "direct_note",
    payload: {},
    to: ["ghost-agent"],
  });

  await outsider.expectError("publish", {
    team_id: teamId,
    event_type: "direct_note",
    payload: {},
    to: ["t7-b"],
  });

  await outsider.expectError("register_events", {
    team_id: teamId,
    events: ["sneaky"],
  });
});

test("8. cross-team isolation (same agent in two teams has separate mailboxes)", async () => {
  const team1 = await setupTeam("t8-a", { events: ["ping"] }, ["t8-shared"]);
  const team2 = await setupTeam("t8-c", { events: ["ping"] });

  const shared = new TestAgent("t8-shared", BASE_URL);
  await shared.joinTeam(team2.token);

  await shared.subscribe(team1.teamId, "t8-a");
  await shared.subscribe(team2.teamId, "t8-c");

  await team1.members["t8-a"].publish(team1.teamId, "ping", { team: 1 });

  const t2Pull = await shared.pull(team2.teamId, { wait_seconds: 0 });
  assert.equal(t2Pull.messages.length, 0);

  const t1Pull = await shared.pull(team1.teamId, { wait_seconds: 0 });
  assert.equal(t1Pull.messages.length, 1);
  assert.deepEqual(t1Pull.messages[0].payload, { team: 1 });

  await team1.members["t8-a"].expectError("publish", {
    team_id: team2.teamId,
    event_type: "ping",
    payload: {},
  });
});

test("9. batch paging (limit: 2 on 5 messages) and ack edge cases", async () => {
  const { teamId, members } = await setupTeam(
    "t9-a",
    { events: ["tick"] },
    ["t9-b"],
  );
  const a = members["t9-a"];
  const b = members["t9-b"];

  await b.subscribe(teamId, "t9-a");
  for (let i = 1; i <= 5; i++) {
    await a.publish(teamId, "tick", { n: i });
  }

  const batch1 = await b.pull(teamId, { limit: 2, wait_seconds: 0 });
  const batch2 = await b.pull(teamId, { limit: 2, wait_seconds: 0 });
  const batch3 = await b.pull(teamId, { limit: 2, wait_seconds: 0 });
  const batch4 = await b.pull(teamId, { limit: 2, wait_seconds: 0 });

  assert.equal(batch1.messages.length, 2);
  assert.equal(batch2.messages.length, 2);
  assert.equal(batch3.messages.length, 1);
  assert.equal(batch4.messages.length, 0);

  const allIds = [...batch1.messages, ...batch2.messages, ...batch3.messages].map(
    (m) => m.id,
  );
  assert.equal(new Set(allIds).size, 5);

  const unknownAck = await b.ack(teamId, ["does-not-exist"]);
  assert.equal(unknownAck.acked, 0);

  const firstAck = await b.ack(teamId, [allIds[0]]);
  assert.equal(firstAck.acked, 1);
  const secondAck = await b.ack(teamId, [allIds[0]]);
  assert.equal(secondAck.acked, 0);
});

test("10. long-poll wake-up and empty poll timeout", async () => {
  const { teamId, members } = await setupTeam(
    "t10-a",
    { events: ["alert"] },
    ["t10-b", "t10-c"],
  );
  const a = members["t10-a"];
  const b = members["t10-b"];
  const c = members["t10-c"];

  await b.subscribe(teamId, "t10-a");

  const startWake = Date.now();
  const waiting = b.pull(teamId, { limit: 10, wait_seconds: 8 });
  await new Promise((r) => setTimeout(r, 800));
  await a.publish(teamId, "alert", { urgent: true });

  const woke = await waiting;
  const wakeMs = Date.now() - startWake;
  assert.equal(woke.messages.length, 1);
  assert.ok(wakeMs < 4000, `Expected quick wake-up, took ${wakeMs}ms`);

  const startEmpty = Date.now();
  const empty = await c.pull(teamId, { wait_seconds: 2 });
  const emptyMs = Date.now() - startEmpty;
  assert.equal(empty.messages.length, 0);
  assert.ok(emptyMs >= 1800, `Expected ~2s wait, got ${emptyMs}ms`);
});

test("11. idempotency_key deduplicates retries and scopes per sender", async () => {
  const { teamId, members } = await setupTeam(
    "t11-a",
    { events: ["evt"] },
    [{ id: "t11-b", opts: { events: ["evt"] } }, "t11-c"],
  );
  const a = members["t11-a"];
  const b = members["t11-b"];
  const c = members["t11-c"];

  await c.subscribe(teamId, "t11-a");
  await c.subscribe(teamId, "t11-b");

  const a1 = await a.publish(teamId, "evt", { from: "a" }, { idempotencyKey: "shared-key" });
  const a2 = await a.publish(teamId, "evt", { from: "a" }, { idempotencyKey: "shared-key" });
  assert.equal(a1.duplicate, false);
  assert.equal(a2.duplicate, true);
  assert.equal(a2.message_id, a1.message_id);

  const b1 = await b.publish(teamId, "evt", { from: "b" }, { idempotencyKey: "shared-key" });
  assert.equal(b1.duplicate, false);
  assert.notEqual(b1.message_id, a1.message_id);

  const cPull = await c.pull(teamId, { limit: 10, wait_seconds: 0 });
  assert.equal(cPull.messages.length, 2);
});

test("12. lease expiry & max-retry cap moves poison pill to dead_letters", async () => {
  const { teamId, members } = await setupTeam("t12-a", {}, ["t12-b"]);
  const a = members["t12-a"];
  const b = members["t12-b"];

  const poison = await a.publish(teamId, "poison", { bad: true }, { to: ["t12-b"] });

  const p1 = await b.pull(teamId, { lease_seconds: 1, max_attempts: 2, wait_seconds: 0 });
  assert.equal(p1.messages.length, 1);
  assert.equal(p1.messages[0].attempts, 1);

  await new Promise((r) => setTimeout(r, 1200));

  const p2 = await b.pull(teamId, { lease_seconds: 1, max_attempts: 2, wait_seconds: 0 });
  assert.equal(p2.messages.length, 1);
  assert.equal(p2.messages[0].attempts, 2);

  await new Promise((r) => setTimeout(r, 1200));

  const p3 = await b.pull(teamId, { lease_seconds: 1, max_attempts: 2, wait_seconds: 0 });
  assert.equal(p3.messages.length, 0);

  const dlq = await b.listDeadLetters(teamId);
  assert.equal(dlq.dead_letters.length, 1);
  assert.equal(dlq.dead_letters[0].id, poison.message_id);
  assert.equal(dlq.dead_letters[0].delivery, "private");
  assert.equal(dlq.dead_letters[0].attempts, 2);
  assert.ok(dlq.dead_letters[0].dead_lettered_at);
});

test("13. unsubscribe stops delivery and is idempotent", async () => {
  const { teamId, members } = await setupTeam(
    "t13-a",
    { events: ["news", "alerts"] },
    ["t13-b", "t13-c"],
  );
  const a = members["t13-a"];
  const b = members["t13-b"];
  const c = members["t13-c"];

  await b.subscribe(teamId, "t13-a", ["news", "alerts"]);
  await c.subscribe(teamId, "t13-a");

  const rem1 = await b.unsubscribe(teamId, "t13-a", ["news"]);
  assert.equal(rem1.removed, 1);

  const rem2 = await b.unsubscribe(teamId, "t13-a", ["news"]);
  assert.equal(rem2.removed, 0);

  const pubNews = await a.publish(teamId, "news", { text: "hi" });
  assert.deepEqual(pubNews.recipients, ["t13-c"]);

  const remAll = await c.unsubscribe(teamId, "t13-a");
  assert.equal(remAll.removed, 1);

  const pubAlerts = await a.publish(teamId, "alerts", { text: "yo" });
  assert.deepEqual(pubAlerts.recipients, ["t13-b"]);
});

test("14. list_subscribers is scoped to caller's own events", async () => {
  const { teamId, members } = await setupTeam(
    "t14-a",
    { events: ["pr_opened", "tests_failed"] },
    ["t14-b", "t14-c", "t14-d"],
  );
  const a = members["t14-a"];
  const b = members["t14-b"];
  const c = members["t14-c"];
  const d = members["t14-d"];

  await b.subscribe(teamId, "t14-a", ["pr_opened"]);
  await c.subscribe(teamId, "t14-a", ["tests_failed"]);
  await d.subscribe(teamId, "t14-a");

  const prSubs = await a.listSubscribers(teamId, "pr_opened");
  assert.deepEqual(prSubs.subscribers, ["t14-b", "t14-d"]);

  const allSubs = await a.listSubscribers(teamId);
  assert.deepEqual(allSubs.wildcard_subscribers, ["t14-d"]);
  assert.deepEqual(allSubs.subscribers_by_event["pr_opened"], ["t14-b", "t14-d"]);
  assert.deepEqual(allSubs.subscribers_by_event["tests_failed"], ["t14-c", "t14-d"]);

  await b.expectError("list_subscribers", {
    team_id: teamId,
    event_type: "pr_opened",
  });
});

test("15. close_event cleans exact subscriptions, keeps wildcard, and is idempotent", async () => {
  const { teamId, members } = await setupTeam(
    "t15-a",
    { events: ["temp_evt", "keep_evt"] },
    ["t15-b", "t15-c"],
  );
  const a = members["t15-a"];
  const b = members["t15-b"];
  const c = members["t15-c"];

  await b.subscribe(teamId, "t15-a", ["temp_evt"]);
  await c.subscribe(teamId, "t15-a");

  const closed1 = await a.closeEvent(teamId, "temp_evt");
  assert.equal(closed1.closed, true);
  assert.equal(closed1.removed_subscriptions, 1);

  const closed2 = await a.closeEvent(teamId, "temp_evt");
  assert.equal(closed2.closed, false);
  assert.equal(closed2.removed_subscriptions, 0);

  await a.expectError("publish", {
    team_id: teamId,
    event_type: "temp_evt",
    payload: {},
  });

  const keepSubs = await a.listSubscribers(teamId, "keep_evt");
  assert.deepEqual(keepSubs.subscribers, ["t15-c"]);
});
